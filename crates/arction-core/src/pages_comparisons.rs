use crate::diff::{compute_diff, load_and_check_dir, DiffReport, DiffSide, DiffSummary};
use crate::git_snapshot::{materialize_git_ref, resolve_commit_oid, GitCommandPolicy};
use crate::pages_bundle::{write_pretty_json_atomic, BuildPagesError};
use crate::problems::CheckStatus;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub const DEFAULT_COMPARISONS_DIR: &str = "comparisons";
pub const COMPARISON_MANIFEST_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ComparisonPairSummary {
    pub id: String,
    pub base_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    pub head_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    pub label: String,
    pub diff_path: String,
    pub base_schema_version: u32,
    pub head_schema_version: u32,
    pub base_status: CheckStatus,
    pub head_status: CheckStatus,
    pub summary: DiffSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ComparisonManifest {
    pub manifest_version: u32,
    pub index_path: String,
    pub pairs: Vec<ComparisonPairSummary>,
}

pub(crate) struct PrecomputedComparisons {
    pub manifest: ComparisonManifest,
    pub diffs: Vec<(String, DiffReport)>,
}

fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn sanitize_ref_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let collapsed = out.replace("..", "-");
    let trimmed = collapsed.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "ref".to_string()
    } else {
        trimmed.to_string()
    }
}

fn allocate_comparison_ids(refs: &[String]) -> Vec<String> {
    let sanitized: Vec<String> = refs.iter().map(|r| sanitize_ref_slug(r)).collect();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for slug in &sanitized {
        *counts.entry(slug.to_ascii_lowercase()).or_insert(0) += 1;
    }

    let is_reserved = |slug: &str| slug == "ref" || slug.eq_ignore_ascii_case("index.json");
    let mut reserved_lower: BTreeSet<String> = BTreeSet::new();
    reserved_lower.insert("index.json".to_string());
    for slug in &sanitized {
        let lower = slug.to_ascii_lowercase();
        if !is_reserved(slug) && counts.get(&lower).copied().unwrap_or(0) == 1 {
            reserved_lower.insert(lower);
        }
    }

    let mut used_lower: BTreeSet<String> = BTreeSet::new();
    used_lower.insert("index.json".to_string());

    refs.iter()
        .zip(sanitized)
        .map(|(raw, slug)| {
            let lower = slug.to_ascii_lowercase();
            let needs_hash =
                is_reserved(&slug) || counts.get(&lower).copied().unwrap_or(0) > 1;
            let id = if needs_hash {
                let hash = fnv1a_64_hex(raw);
                let short = format!("{slug}-{}", &hash[..8]);
                let short_lower = short.to_ascii_lowercase();
                if !used_lower.contains(&short_lower) && !reserved_lower.contains(&short_lower) {
                    short
                } else {
                    let full = format!("{slug}-{hash}");
                    let full_lower = full.to_ascii_lowercase();
                    if !used_lower.contains(&full_lower) && !reserved_lower.contains(&full_lower) {
                        full
                    } else {
                        let mut suffix = 2usize;
                        loop {
                            let candidate = format!("{slug}-{hash}-{suffix}");
                            let cand_lower = candidate.to_ascii_lowercase();
                            if !used_lower.contains(&cand_lower)
                                && !reserved_lower.contains(&cand_lower)
                            {
                                break candidate;
                            }
                            suffix += 1;
                        }
                    }
                }
            } else {
                slug
            };
            used_lower.insert(id.to_ascii_lowercase());
            id
        })
        .collect()
}

fn dedupe_compare_refs(compare_refs: &[String]) -> Result<Vec<String>, BuildPagesError> {
    let mut seen = BTreeSet::new();
    let mut deduped = Vec::new();
    for raw in compare_refs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(BuildPagesError::CompareError(
                "comparison Git ref must not be empty".to_string(),
            ));
        }
        if seen.insert(trimmed.to_string()) {
            deduped.push(trimmed.to_string());
        }
    }
    Ok(deduped)
}

pub(crate) fn precompute_comparisons(
    project_root: &Path,
    compare_refs: &[String],
) -> Result<Option<PrecomputedComparisons>, BuildPagesError> {
    let refs = dedupe_compare_refs(compare_refs)?;
    if refs.is_empty() {
        return Ok(None);
    }

    let policy = GitCommandPolicy {
        offline: true,
        read_only: true,
        suppress_window: false,
    };

    let (head_project, head_check) = load_and_check_dir(DiffSide::Head, "current", project_root)
        .map_err(|err| BuildPagesError::CompareError(err.to_string()))?;
    let head_commit = resolve_commit_oid("HEAD", project_root, policy);
    let ids = allocate_comparison_ids(&refs);

    let mut pairs = Vec::with_capacity(refs.len());
    let mut diffs = Vec::with_capacity(refs.len());

    for (base_ref, id) in refs.into_iter().zip(ids) {
        let snapshot = materialize_git_ref(DiffSide::Base, &base_ref, project_root, policy)
            .map_err(|err| BuildPagesError::CompareError(err.to_string()))?;
        let base_commit = resolve_commit_oid(&base_ref, project_root, policy);
        let (base_project, base_check) =
            load_and_check_dir(DiffSide::Base, &base_ref, snapshot.path())
                .map_err(|err| BuildPagesError::CompareError(err.to_string()))?;

        let report = compute_diff(
            base_ref.clone(),
            &base_project,
            &base_check,
            "current".to_string(),
            &head_project,
            &head_check,
        );

        let diff_path = format!("{DEFAULT_COMPARISONS_DIR}/{id}/diff.json");
        let pair = ComparisonPairSummary {
            id,
            label: format!("{base_ref} → current"),
            base_ref,
            base_commit,
            head_ref: "current".to_string(),
            head_commit: head_commit.clone(),
            diff_path: diff_path.clone(),
            base_schema_version: base_check.schema_version,
            head_schema_version: head_check.schema_version,
            base_status: report.base_status,
            head_status: report.head_status,
            summary: report.summary.clone(),
        };
        pairs.push(pair);
        diffs.push((diff_path, report));
    }

    let manifest = ComparisonManifest {
        manifest_version: COMPARISON_MANIFEST_VERSION,
        index_path: format!("{DEFAULT_COMPARISONS_DIR}/index.json"),
        pairs,
    };

    Ok(Some(PrecomputedComparisons { manifest, diffs }))
}

pub(crate) fn write_precomputed_comparisons(
    precomputed: &PrecomputedComparisons,
    root_dir: &Path,
) -> Result<(), BuildPagesError> {
    for (rel_path, report) in &precomputed.diffs {
        let dest = root_dir.join(rel_path);
        write_pretty_json_atomic(&dest, report, "comparison diff")?;
    }

    let index_dest = root_dir.join(&precomputed.manifest.index_path);
    write_pretty_json_atomic(&index_dest, &precomputed.manifest, "comparison manifest")?;
    Ok(())
}

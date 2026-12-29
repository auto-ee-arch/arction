use super::*;

fn resolve_target_file(
    project: &LoadedProject,
    explicit: Option<&str>,
) -> Result<String, PackError> {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let clean = validate_target_file_path(raw).map_err(|err| PackError::InvalidTargetFile {
            path: raw.to_string(),
            message: err.to_string(),
        })?;
        validate_target_file_matches_layer(project, EntityKind::Pdu, &clean).map_err(|err| {
            PackError::InvalidTargetFile {
                path: clean.clone(),
                message: err.to_string(),
            }
        })?;
        return Ok(clean);
    }

    if validate_target_file_matches_layer(project, EntityKind::Pdu, DEFAULT_AUTOPACK_FILE).is_ok() {
        return Ok(DEFAULT_AUTOPACK_FILE.to_string());
    }

    default_target_file(project, EntityKind::Pdu).map_err(|err| PackError::InvalidTargetFile {
        path: DEFAULT_AUTOPACK_FILE.to_string(),
        message: err.to_string(),
    })
}

fn apply_records_to_file_content(
    target_file: &str,
    original: &str,
    records: &[EntityRecord],
) -> Result<String, PackError> {
    let mut current = original.to_string();
    for rec in records {
        let val = rec.to_clean_yaml_value()?;
        current = append_section_item(&current, rec.section_key(), &val)
            .map_err(|message| MutationError::InvalidPatch { message })?;
    }
    let _: CommunicationFile = serde_yaml_ng::from_str(current.trim_start_matches('\u{feff}'))
        .map_err(|err| MutationError::SchemaValidationFailed {
            file: target_file.to_owned(),
            message: err.to_string(),
        })?;
    Ok(current)
}

struct DraftBuildResult {
    plan: PackPlan,
    input_revision: u64,
}

// A local change detector, valid only for the lifetime of a preview.
fn load_pack_inputs(root: &Path) -> (crate::LoadResult, u64) {
    let mut revision = DefaultHasher::new();
    root.hash(&mut revision);
    let loaded = crate::loader::load_semantic_project_observed(root, &mut |path, text| {
        path.hash(&mut revision);
        text.hash(&mut revision);
    });
    (loaded, revision.finish())
}

fn build_pack_plan(
    project_root: &Path,
    options: &PackOptions,
) -> Result<DraftBuildResult, PackError> {
    let (loaded, input_revision) = load_pack_inputs(project_root);
    let Some(project) = loaded.project else {
        return Err(PackError::ProjectLoadFailed(loaded.problems));
    };
    if !project.manifest.supports_v2_packing() {
        return Err(PackError::RequiresSchemaV2 {
            schema_version: project.manifest.schema_version,
        });
    }

    let target_file = resolve_target_file(&project, options.target_file.as_deref())?;
    let (baseline, unpacked, _) = check_loaded_project_with_unpacked(
        &project,
        loaded.schema_version,
        project_root.display().to_string(),
        loaded.problems.clone(),
    );
    let routes = &baseline.budgets.network.routes;
    let unpacked_list = unpacked.unwrap_or_default();

    let candidate_ifaces = planner::candidates(&project, options, &unpacked_list)?;
    let ordered_interface_ids: Vec<String> =
        candidate_ifaces.iter().map(|i| i.id.clone()).collect();

    let Draft {
        target_file,
        records,
        planned,
        skipped,
        mut conflict_messages,
    } = Planner::new(&project, routes, target_file).generate(candidate_ifaces, routes);
    let draft_yaml = if records.is_empty() {
        String::new()
    } else {
        apply_records_to_file_content(&target_file, "", &records)?
    };
    let abs_target = project_root.join(&target_file);
    let existed = abs_target.exists();
    let original_content = if existed {
        fs::read_to_string(&abs_target)
            .map_err(|err| PackError::IoError(format!("failed to read '{target_file}': {err}")))?
    } else {
        String::new()
    };

    let file_patches = if records.is_empty() {
        Vec::new()
    } else {
        let updated_content = if original_content.is_empty() {
            draft_yaml.clone()
        } else {
            apply_records_to_file_content(&target_file, &original_content, &records)?
        };
        vec![PackFilePatch {
            file: target_file.clone(),
            existed,
            content: updated_content,
            patch_yaml: draft_yaml.clone(),
        }]
    };

    // Validate the resulting project in memory without mutating disk.
    let mut preview_project = project.clone();
    for rec in &records {
        match rec {
            EntityRecord::Pdu(v) => preview_project.pdus.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::Frame(v) => preview_project.frames.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::ScheduleTable(v) => preview_project.schedule_tables.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::SocketConnection(v) => preview_project.socket_connections.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            EntityRecord::ServiceBinding(v) => preview_project.service_bindings.push(Sourced {
                item: v.clone(),
                file: target_file.clone(),
                span: None,
            }),
            _ => {}
        }
    }

    let (preview_report, remaining_opt, _) = check_loaded_project_with_unpacked(
        &preview_project,
        loaded.schema_version,
        project_root.to_string_lossy().to_string(),
        loaded.problems,
    );
    let remaining_unpacked = remaining_opt.unwrap_or_default();

    for problem in &preview_report.problems {
        if problem.severity == Severity::Error && !baseline.problems.contains(problem) {
            conflict_messages.push(format!("[{}] {}", problem.code, problem.message));
        }
    }
    for item in &remaining_unpacked {
        if ordered_interface_ids.contains(&item.interface_id) {
            conflict_messages.push(format!(
                "Interface '{}' remains unpacked: {}",
                item.interface_id,
                item.reasons.join("; ")
            ));
        }
    }
    let has_conflicts = !conflict_messages.is_empty();

    let mut revision = DefaultHasher::new();
    input_revision.hash(&mut revision);
    options.interface_ids.hash(&mut revision);
    target_file.hash(&mut revision);
    existed.hash(&mut revision);
    original_content.hash(&mut revision);
    draft_yaml.hash(&mut revision);

    Ok(DraftBuildResult {
        plan: PackPlan {
            plan_revision: format!("{:016x}", revision.finish()),
            target_file,
            ordered_interface_ids,
            entities: planned,
            skipped,
            draft_yaml,
            file_patches,
            preview_status: preview_report.status,
            preview_problems: preview_report.problems,
            remaining_unpacked,
            has_conflicts,
            conflict_messages,
        },
        input_revision,
    })
}

pub fn suggest_pack(project_root: &Path, options: &PackOptions) -> Result<PackPlan, PackError> {
    build_pack_plan(project_root, options).map(|res| res.plan)
}

pub fn apply_pack(
    project_root: &Path,
    options: &PackOptions,
) -> Result<PackApplyOutcome, PackError> {
    apply_pack_observed(project_root, options, None)
}

pub fn apply_pack_observed(
    project_root: &Path,
    options: &PackOptions,
    observer: Option<&dyn WriteObserver>,
) -> Result<PackApplyOutcome, PackError> {
    apply_pack_guarded(project_root, options, observer, None)
}

pub fn apply_pack_guarded(
    project_root: &Path,
    options: &PackOptions,
    observer: Option<&dyn WriteObserver>,
    expected_revision: Option<&str>,
) -> Result<PackApplyOutcome, PackError> {
    let built = build_pack_plan(project_root, options)?;
    if expected_revision.is_some_and(|expected| expected != built.plan.plan_revision) {
        return Err(PackError::StalePreview);
    }
    if built.plan.has_conflicts {
        return Err(PackError::Conflicts(built.plan.conflict_messages));
    }
    let mut written_files = Vec::new();
    for patch in &built.plan.file_patches {
        let abs = project_root.join(&patch.file);
        if let Some(obs) = observer {
            obs.before_write(&patch.file, patch.content.as_bytes());
        }
        atomic_write_checked(&abs, patch.content.as_bytes(), || {
            if load_pack_inputs(project_root).1 != built.input_revision {
                return Err(std::io::Error::other(PackError::StalePreview));
            }
            Ok(())
        })
        .map_err(|err| PackError::IoError(format!("failed to write '{}': {err}", patch.file)))?;
        written_files.push(patch.file.clone());
    }

    let loaded = load_semantic_project(project_root);
    let Some(project) = loaded.project else {
        return Err(PackError::ProjectLoadFailed(loaded.problems));
    };
    let (report, remaining, _) = check_loaded_project_with_unpacked(
        &project,
        loaded.schema_version,
        project_root.to_string_lossy().to_string(),
        loaded.problems,
    );

    Ok(PackApplyOutcome {
        written_files,
        created_entities: built.plan.entities,
        status: report.status,
        problems: report.problems,
        remaining_unpacked: remaining.unwrap_or_default(),
    })
}

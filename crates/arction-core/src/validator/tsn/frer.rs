use crate::model::{Frer, RecoveryAlgorithm};

pub(super) fn recovery_error(config: &Frer, rate_hz: Option<f64>) -> Option<String> {
    let recovery = &config.sequence_recovery;
    let delay = config.max_differential_delay_us;
    if delay == 0 || recovery.history_length == 0 {
        return Some("FRER max_differential_delay_us and history_length must be positive".into());
    }
    if u64::from(recovery.reset_timeout_ms) * 1000 <= u64::from(delay) {
        return Some(format!(
            "FRER reset_timeout_ms must outlast the differential delay of {delay} µs"
        ));
    }
    // With one frame per period, keep the current sequence number and
    // any older frames still in flight within the configured delay bound.
    let periods = rate_hz.filter(|hz| *hz > 0.0).map(|hz| {
        let count = f64::from(delay) * hz / 1e6;
        // Rate conversion and the two operations may straddle an exact
        // period. Snap only within rounding error, before Match or ceil.
        let nearest = count.round();
        if (count - nearest).abs() <= 3.0 * f64::EPSILON * count {
            nearest
        } else {
            count
        }
    });
    match recovery.algorithm {
        RecoveryAlgorithm::Match if recovery.history_length != 1 || periods.is_some_and(|n| n >= 1.0) =>
            Some("Match recovery needs history_length 1 and differential delay below one known stream period".into()),
        RecoveryAlgorithm::Vector => {
            let minimum = periods?.ceil() + 1.0;
            (f64::from(recovery.history_length) < minimum).then(|| {
                format!("Vector recovery needs history_length ≥ {minimum} for the configured differential delay and stream rate")
            })
        }
        _ => None,
    }
}

pub(super) struct Member<'a> {
    pub links: &'a [String],
    // Node at the Link boundary (None at a Network) and elapsed µs.
    pub stops: Vec<(Option<&'a str>, f64)>,
}

// All copies belong to one stream before replication and after elimination.
pub(super) fn differential_delay(config: &Frer, members: &[Member<'_>]) -> Result<f64, String> {
    let (mut fastest, mut slowest) = (f64::INFINITY, 0.0_f64);
    let mut common = None;
    let mut segments = std::collections::BTreeSet::new();
    for member in members {
        let start = member
            .stops
            .iter()
            .position(|&(id, _)| id == Some(config.replication_node.as_str()));
        let end = member
            .stops
            .iter()
            .position(|&(id, _)| id == Some(config.elimination_node.as_str()));
        let Some((start, end)) = start.zip(end).filter(|(a, b)| a < b) else {
            return Err(format!(
                "Every FRER path must visit replication Node '{}' before elimination Node '{}'",
                config.replication_node, config.elimination_node
            ));
        };
        let elapsed = member.stops[end].1 - member.stops[start].1;
        fastest = fastest.min(elapsed);
        slowest = slowest.max(elapsed);
        let outside = (&member.links[..start], &member.links[end..]);
        if common.is_some_and(|prior| prior != outside) {
            return Err("FRER paths must coincide before replication and after elimination".into());
        }
        common = Some(outside);
        if !segments.insert(&member.links[start..end]) {
            return Err("FRER paths must differ between replication and elimination".into());
        }
    }
    Ok(slowest - fastest)
}

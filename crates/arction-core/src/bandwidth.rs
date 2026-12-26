/// Choose once per row, including both sides of a budget change.
pub struct BandwidthUnit {
    pub label: &'static str,
    scale: f64,
}

impl BandwidthUnit {
    pub fn for_capacity(capacity: Option<f64>) -> Self {
        match capacity {
            Some(c) if c < 1.0 => Self {
                label: "kbps",
                scale: 1000.0,
            },
            Some(c) if c >= 1000.0 => Self {
                label: "Gbps",
                scale: 0.001,
            },
            _ => Self {
                label: "Mbps",
                scale: 1.0,
            },
        }
    }

    pub fn number(&self, mbps: f64) -> String {
        let v = mbps * self.scale;
        if v == 0.0 {
            return "0".into();
        }
        let digits = (5.0 - v.abs().log10().floor()).max(0.0) as usize;
        let s = format!("{v:.digits$}");
        if digits == 0 {
            s
        } else {
            s.trim_end_matches('0').trim_end_matches('.').into()
        }
    }

    pub fn measurement(&self, mbps: f64) -> String {
        format!("{} {}", self.number(mbps), self.label)
    }

    pub fn delta(&self, before: Option<f64>, after: Option<f64>, delta: f64) -> String {
        let value = |v: Option<f64>| v.map(|x| self.number(x)).unwrap_or_else(|| "—".into());
        let sign = if delta >= 0.0 { "+" } else { "" };
        format!(
            "{} → {} {} ({sign}{})",
            value(before),
            value(after),
            self.label,
            self.measurement(delta)
        )
    }
}

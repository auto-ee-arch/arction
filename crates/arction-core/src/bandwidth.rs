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
        if v.abs() < 0.005 {
            return if v < 0.0 { ">-0.01" } else { "<0.01" }.into();
        }
        let text = format!("{v:.2}");
        text.trim_end_matches('0').trim_end_matches('.').into()
    }

    fn smaller_unit(&self, mbps: f64) -> Option<Self> {
        if mbps == 0.0 || (mbps * self.scale).abs() >= 0.01 {
            return None;
        }
        [(1.0, "Mbps"), (1000.0, "kbps"), (1e6, "bps")]
            .into_iter()
            .find(|&(scale, _)| scale > self.scale && ((mbps * scale).abs() >= 0.01 || scale == 1e6))
            .map(|(scale, label)| Self { scale, label })
    }

    /// The capacity already carries the unit unless the load needs a smaller one.
    pub fn load(&self, mbps: f64) -> String {
        match self.smaller_unit(mbps) {
            Some(unit) => unit.measurement(mbps),
            None => self.number(mbps),
        }
    }

    pub fn measurement(&self, mbps: f64) -> String {
        let smaller = self.smaller_unit(mbps);
        let unit = smaller.as_ref().unwrap_or(self);
        format!("{} {}", unit.number(mbps), unit.label)
    }

    pub fn delta(&self, before: Option<f64>, after: Option<f64>, delta: f64) -> String {
        let adaptive = [before, after].into_iter().flatten().any(|v| self.smaller_unit(v).is_some());
        let value = |v: Option<f64>| v.map(|x| {
            if adaptive { self.measurement(x) } else { self.number(x) }
        }).unwrap_or_else(|| "—".into());
        let suffix = if adaptive { String::new() } else { format!(" {}", self.label) };
        let sign = if delta >= 0.0 { "+" } else { "" };
        format!(
            "{} → {}{suffix} ({sign}{})",
            value(before),
            value(after),
            self.measurement(delta)
        )
    }
}

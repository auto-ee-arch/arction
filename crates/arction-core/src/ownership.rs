use crate::model::{
    DiagnosticRoute, FunctionAllocation, Interface, InterfaceRoute, Link, LoadedProject,
    LogicalFunction, Network, Node, PowerChannel, PowerRail, Sourced, Team,
};
use std::collections::BTreeMap;
use std::fmt;

pub trait OwnedEntity {
    fn id(&self) -> &str;
    fn owner(&self) -> Option<&str>;
    fn domain(&self) -> Option<&str>;
}

macro_rules! impl_owned_entity {
    ($($ty:ty),* $(,)?) => {
        $(
            impl OwnedEntity for $ty {
                fn id(&self) -> &str {
                    &self.id
                }
                fn owner(&self) -> Option<&str> {
                    self.owner.as_deref()
                }
                fn domain(&self) -> Option<&str> {
                    self.domain.as_deref()
                }
            }
        )*
    };
}

impl_owned_entity!(
    LogicalFunction,
    Interface,
    crate::model::Pdu,
    Node,
    Network,
    Link,
    PowerRail,
    PowerChannel,
    FunctionAllocation,
    InterfaceRoute,
    DiagnosticRoute,
);

#[derive(Debug, Clone, Copy)]
pub struct OwnedEntityRef<'a> {
    pub id: &'a str,
    pub file: &'a str,
    pub owner: Option<&'a str>,
    pub domain: Option<&'a str>,
}

impl LoadedProject {
    pub fn for_each_owned_entity<'a, F>(&'a self, mut f: F)
    where
        F: FnMut(OwnedEntityRef<'a>),
    {
        self.for_each_owned_entity_with_line(|entity, _line| f(entity));
    }

    pub(crate) fn for_each_owned_entity_with_line<'a, F>(&'a self, mut f: F)
    where
        F: FnMut(OwnedEntityRef<'a>, Option<usize>),
    {
        fn visit_slice<'a, T: OwnedEntity>(
            items: &'a [Sourced<T>],
            f: &mut impl FnMut(OwnedEntityRef<'a>, Option<usize>),
        ) {
            for s in items {
                f(
                    OwnedEntityRef {
                        id: s.item.id(),
                        file: s.file.as_str(),
                        owner: s.item.owner(),
                        domain: s.item.domain(),
                    },
                    s.span.map(|sp| sp.start_line),
                );
            }
        }

        visit_slice(&self.functions, &mut f);
        visit_slice(&self.interfaces, &mut f);
        if self.manifest.supports_v2_packing() {
            let signals = self.signal_index();
            let domains: BTreeMap<_, _> = self
                .networks
                .iter()
                .map(|n| (&n.item.id, n.item.domain()))
                .collect();
            for (id, network, owner, file, span) in self
                .frames
                .iter()
                .map(|s| {
                    (
                        &s.item.id,
                        &s.item.network,
                        s.item.owner.as_deref(),
                        &s.file,
                        s.span,
                    )
                })
                .chain(self.schedule_tables.iter().map(|s| {
                    (
                        &s.item.id,
                        &s.item.network,
                        s.item.owner.as_deref(),
                        &s.file,
                        s.span,
                    )
                }))
            {
                f(
                    OwnedEntityRef {
                        id,
                        file,
                        owner,
                        domain: domains.get(network).copied().flatten(),
                    },
                    span.map(|s| s.start_line),
                );
            }
            let pdu_by_id: BTreeMap<_, _> = self
                .pdus
                .iter()
                .map(|p| (p.item.id.as_str(), &p.item))
                .collect();
            for s in &self.socket_connections {
                let net_domain = s
                    .item
                    .network
                    .as_ref()
                    .and_then(|net_id| domains.get(net_id).copied().flatten());
                let pdu_domain = s
                    .item
                    .pdus
                    .first()
                    .and_then(|pdu_id| pdu_by_id.get(pdu_id.as_str()))
                    .and_then(|pdu| signals.pdu_domain(pdu));
                f(
                    OwnedEntityRef {
                        id: &s.item.id,
                        file: &s.file,
                        owner: s.item.owner.as_deref(),
                        domain: net_domain.or(pdu_domain),
                    },
                    s.span.map(|sp| sp.start_line),
                );
            }
            for s in &self.pdus {
                f(
                    OwnedEntityRef {
                        id: &s.item.id,
                        file: &s.file,
                        owner: s.item.owner(),
                        domain: signals.pdu_domain(&s.item),
                    },
                    s.span.map(|sp| sp.start_line),
                );
            }
            let fn_domains: BTreeMap<&str, Option<&str>> = self
                .functions
                .iter()
                .map(|func| (func.item.id.as_str(), func.item.domain.as_deref()))
                .collect();
            let iface_producers: BTreeMap<&str, Option<&str>> = self
                .interfaces
                .iter()
                .map(|iface| (iface.item.id.as_str(), iface.item.producer_id()))
                .collect();
            for s in &self.service_bindings {
                let producer_domain = iface_producers
                    .get(s.item.interface.as_str())
                    .copied()
                    .flatten()
                    .and_then(|producer| fn_domains.get(producer).copied().flatten());
                f(
                    OwnedEntityRef {
                        id: &s.item.id,
                        file: &s.file,
                        owner: s.item.owner.as_deref(),
                        domain: producer_domain,
                    },
                    s.span.map(|sp| sp.start_line),
                );
            }
        }
        visit_slice(&self.nodes, &mut f);
        visit_slice(&self.networks, &mut f);
        visit_slice(&self.links, &mut f);
        visit_slice(&self.power_rails, &mut f);
        visit_slice(&self.power_channels, &mut f);
        visit_slice(&self.function_allocations, &mut f);
        visit_slice(&self.interface_routes, &mut f);
        if self.manifest.supports_v2_packing() {
            let node_domains: BTreeMap<&str, Option<&str>> = self
                .nodes
                .iter()
                .map(|n| (n.item.id.as_str(), n.item.domain.as_deref()))
                .collect();
            for s in &self.diagnostic_routes {
                let target_domain = node_domains
                    .get(s.item.target.as_str())
                    .copied()
                    .flatten();
                f(
                    OwnedEntityRef {
                        id: &s.item.id,
                        file: &s.file,
                        owner: s.item.owner.as_deref(),
                        domain: s.item.domain.as_deref().or(target_domain),
                    },
                    s.span.map(|sp| sp.start_line),
                );
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnerResolutionIssue {
    UnknownExplicitOwner {
        team_id: String,
    },
    UnknownDomain {
        domain_id: String,
    },
    DomainMissingDefaultOwner {
        domain_id: String,
    },
    DomainUnknownDefaultOwner {
        domain_id: String,
        team_id: String,
    },
    NoOwnerOrDomain,
}

impl OwnerResolutionIssue {
    pub fn describe(&self, entity_id: &str) -> String {
        match self {
            Self::UnknownExplicitOwner { team_id } => {
                format!("element '{entity_id}' references unknown explicit owner Team '{team_id}'")
            }
            Self::UnknownDomain { domain_id } => format!(
                "element '{entity_id}' has no explicit owner and references unknown domain '{domain_id}'"
            ),
            Self::DomainMissingDefaultOwner { domain_id } => format!(
                "element '{entity_id}' has no explicit owner and its domain '{domain_id}' has no default_owner"
            ),
            Self::DomainUnknownDefaultOwner { domain_id, team_id } => format!(
                "element '{entity_id}' has no explicit owner and its domain '{domain_id}' references unknown default_owner '{team_id}'"
            ),
            Self::NoOwnerOrDomain => format!(
                "element '{entity_id}' has no explicit owner and no domain to inherit a default owner from"
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnresolvedOwner {
    pub file: String,
    pub entity_id: String,
    pub issue: OwnerResolutionIssue,
}

impl UnresolvedOwner {
    pub fn message(&self) -> String {
        self.issue.describe(&self.entity_id)
    }
}

impl fmt::Display for UnresolvedOwner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.file, self.message())
    }
}

pub struct OwnerResolver<'a> {
    teams_by_id: BTreeMap<&'a str, &'a Team>,
    domain_default_owner: BTreeMap<&'a str, Option<&'a str>>,
}

impl<'a> OwnerResolver<'a> {
    pub fn from_project(project: &'a LoadedProject) -> Self {
        let mut teams_by_id: BTreeMap<&'a str, &'a Team> = BTreeMap::new();
        for s in &project.teams {
            teams_by_id.entry(s.item.id.as_str()).or_insert(&s.item);
        }

        let mut domain_default_owner: BTreeMap<&'a str, Option<&'a str>> = BTreeMap::new();
        for s in &project.domains {
            domain_default_owner
                .entry(s.item.id.as_str())
                .or_insert(s.item.default_owner.as_deref());
        }

        Self {
            teams_by_id,
            domain_default_owner,
        }
    }

    pub fn team(&self, team_id: &str) -> Option<&'a Team> {
        self.teams_by_id.get(team_id).copied()
    }

    pub fn resolve(&self, entity: OwnedEntityRef<'a>) -> Result<&'a str, OwnerResolutionIssue> {
        if let Some(explicit) = entity.owner {
            if let Some((&team_id, _)) = self.teams_by_id.get_key_value(explicit) {
                return Ok(team_id);
            }
            return Err(OwnerResolutionIssue::UnknownExplicitOwner {
                team_id: explicit.to_string(),
            });
        }

        if let Some(dom) = entity.domain {
            match self.domain_default_owner.get(dom) {
                Some(Some(default_team)) => {
                    if let Some((&team_id, _)) = self.teams_by_id.get_key_value(default_team) {
                        return Ok(team_id);
                    }
                    return Err(OwnerResolutionIssue::DomainUnknownDefaultOwner {
                        domain_id: dom.to_string(),
                        team_id: (*default_team).to_string(),
                    });
                }
                Some(None) => {
                    return Err(OwnerResolutionIssue::DomainMissingDefaultOwner {
                        domain_id: dom.to_string(),
                    });
                }
                None => {
                    return Err(OwnerResolutionIssue::UnknownDomain {
                        domain_id: dom.to_string(),
                    });
                }
            }
        }

        Err(OwnerResolutionIssue::NoOwnerOrDomain)
    }
}

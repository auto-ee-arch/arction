/**
 * Schema 1.5 / Arction 0.8 frontend contracts (ADRs 0044-0048).
 * Shared between Desktop Studio and static Web Explorer 2.5.0.
 */

export interface PduModeLoadRow {
  pdu_id: string;
  pdu_name: string;
  frame_id: string;
  tx_ecu_ref: string;
  trigger_type: 'cyclic' | 'event' | 'mixed';
  nominal_period_ms: number;
  worst_case_period_ms: number;
  c_worst_ms: number;
  nominal_load_pct: number;
  worst_case_load_pct: number;
  active_in_sleep: boolean;
}

export interface PduBusModeReport {
  bus_id: string;
  bus_name: string;
  bus_type: string;
  mode: string;
  nominal_load_pct: number;
  worst_case_load_pct: number;
  active_pdu_count: number;
  pdus: PduModeLoadRow[];
}

export interface PduNmReport {
  modes: string[];
  by_mode: Record<string, PduBusModeReport[]>;
  nm_clusters: Array<{
    id: string;
    name: string;
    bus_ref: string;
    states: string[];
    sleep_allowed_pdu_refs: string[];
    wake_ecu_refs: string[];
  }>;
  timeout_violations: Array<{
    pdu_id: string;
    pdu_name: string;
    frame_id: string;
    bus_id: string;
    mode: string;
    rx_timeout_ms: number;
    arrival_upper_bound_ms: number;
    nominal_period_ms: number;
    frame_wcrt_ms: number;
  }>;
  sleep_violations: Array<{
    pdu_id: string;
    pdu_name: string;
    frame_id: string;
    bus_id: string;
    tx_ecu_ref: string;
    nm_cluster_id: string | null;
    reason: string;
  }>;
}

export interface SoaEndpointInfo {
  id: string;
  name: string;
  ecu_ref: string;
  bus_ref: string;
  vlan_id: number;
  protocol: 'TCP' | 'UDP';
  ip_address: string;
  port: number;
  multicast_ip?: string | null;
}

export interface SoaInstanceInfo {
  id: string;
  name: string;
  service_ref: string;
  service_id: number | null;
  instance_id: number;
  major_version: number;
  minor_version: number;
  provider_ecu_ref: string;
  provider_endpoint_ref: string;
  provider_endpoint: SoaEndpointInfo | null;
  sd_offer: boolean;
  consumers: Array<{
    consumer_ecu_ref: string;
    consumer_endpoint_ref?: string | null;
    sd_find: boolean;
    subscribed_eventgroup_ids: number[];
  }>;
}

export interface SoaInstancesReport {
  instances: SoaInstanceInfo[];
  endpoints: SoaEndpointInfo[];
  instances_by_service: Record<string, SoaInstanceInfo[]>;
  issues: Array<{
    issue_type: string;
    severity: string;
    entity_id: string;
    message: string;
  }>;
  summary: {
    service_count: number;
    instance_count: number;
    endpoint_count: number;
    multi_instance_services: string[];
    issue_count: number;
  };
}

export interface EthernetQosReport {
  flows: Array<{
    id: string;
    name: string;
    source_ecu_ref: string;
    dest_ecu_refs: string[];
    vlan_id: number;
    dest_vlan_id?: number | null;
    cross_vlan: boolean;
    pcp: number;
    multicast_group?: string | null;
    nominal_mbps: number;
    burst_mbps: number;
    is_ota_burst: boolean;
    requires_time_sync: boolean;
    requires_tsn_schedule: boolean;
    time_sync_status: string;
    tsn_schedule_status: string;
    assessment_note?: string | null;
    breakpoints: Array<{ flow_id: string; dest_ecu_ref: string; kind: string; reason: string }>;
  }>;
  vlan_breakpoints: Array<{
    flow_id: string;
    dest_ecu_ref: string;
    kind: string;
    vlan_id: number;
    dest_vlan_id: number;
    breakpoint_ecu_ref: string;
    reason: string;
  }>;
  port_loads: Array<{
    ecu_id: string;
    port_name: string;
    speed_mbps: number;
    time_sync_role: string;
    baseline_mbps: number;
    with_ota_mbps: number;
    delta_mbps: number;
    baseline_util_pct: number;
    with_ota_util_pct: number;
    overloaded_baseline: boolean;
    overloaded_with_ota: boolean;
    flow_ids: string[];
  }>;
  queue_loads: Array<{
    ecu_id: string;
    port_name: string;
    pcp: number;
    priority: number;
    shaper: string;
    budget_mbps: number;
    baseline_mbps: number;
    with_ota_mbps: number;
    delta_mbps: number;
    baseline_util_pct: number;
    with_ota_util_pct: number;
    over_budget_baseline: boolean;
    over_budget_with_ota: boolean;
  }>;
  overloaded_ports: string[];
  overloaded_queues: Array<Record<string, unknown>>;
  unassessed_checks: Array<{
    flow_id: string;
    flow_name: string;
    time_sync_status: string;
    tsn_schedule_status: string;
    reason: string;
  }>;
  link_failures: Array<{
    bus_id: string;
    bus_name: string;
    failed_link: string;
    reachability: {
      reachable: boolean;
      disconnected_members: string[];
      affected_flows: string[];
      activated_standby_links: string[];
    };
    recovery_latency: {
      recovery_ms: number | null;
      recovery_status: 'modeled' | 'verified' | 'unassessed';
    };
  }>;
  summary: {
    flow_count: number;
    ota_flow_count: number;
    vlan_breakpoint_count: number;
    unassessed_count: number;
    overloaded_port_count: number;
    overloaded_queue_count: number;
    link_failure_scenario_count: number;
  };
}

export interface DiagnosticsReport {
  offline_only: true;
  services: Array<{
    id: string;
    name: string;
    sid: string;
    required_sessions: string[];
    required_security_level: number;
    did_refs: string[];
    dtc_refs: string[];
    timeout_p2_ms: number;
    timeout_p2_star_ms: number;
  }>;
  paths: Array<{
    id: string;
    name: string;
    access_kind: 'local' | 'remote';
    requester_ecu_ref: string;
    target_ecu_ref: string;
    gateway_ecu_refs: string[];
    transport: 'DoIP' | 'DoCAN';
    tx_address: string;
    rx_address?: string | null;
    request_bus_refs: string[];
    response_bus_refs: string[];
    request_hops: Array<{ from_ecu: string; to_ecu: string; bus_ref: string | null; connected: boolean }>;
    response_hops: Array<{ from_ecu: string; to_ecu: string; bus_ref: string | null; connected: boolean }>;
    allowed_sessions: string[];
    authorized_security_level: number;
    services: Array<{
      service_id: string;
      name: string;
      sid: string;
      required_sessions: string[];
      required_security_level: number;
      session_ok: boolean;
      security_ok: boolean;
    }>;
    issue_count: number;
  }>;
  issues: Array<{
    issue_type: string;
    severity: string;
    entity_id: string;
    message: string;
  }>;
  summary: {
    service_count: number;
    path_count: number;
    local_path_count: number;
    remote_path_count: number;
    dual_access_targets: string[];
    issue_count: number;
  };
}

export interface CybersecurityReport {
  standard: string;
  isolated_from_iso26262_safety: boolean;
  zones: Array<{ id: string; name: string; trust_level: string; ecu_refs: string[]; bus_refs: string[] }>;
  trust_boundaries: Array<{ id: string; name: string; zone_a_ref: string; zone_b_ref: string; gateway_ecu_refs: string[] }>;
  access_rules: Array<{
    id: string;
    name: string;
    source_zone_ref: string;
    target_zone_ref: string;
    protocol: string;
    port_or_can_id?: string | null;
    action: 'allow' | 'deny';
    priority: number;
    boundary_ref?: string | null;
  }>;
  cyber_assets: Array<{
    id: string;
    name: string;
    cal_level: string;
    security_properties: string[];
    target_entity_refs: string[];
  }>;
  data_flows: Array<{
    id: string;
    name: string;
    source_ref: string;
    target_ref: string;
    source_zones: string[];
    target_zones: string[];
    cross_zone: boolean;
    matched_rule_refs: string[];
    crypto_authenticated: boolean;
    e2e_only: boolean;
    asset_refs: string[];
  }>;
  threat_scenarios: Array<{
    id: string;
    name: string;
    attack_vector: string;
    risk_level: string;
    cal_level: string;
    asset_refs: string[];
  }>;
  cybersecurity_goals: Array<{
    id: string;
    name: string;
    cal_level: string;
    threat_refs: string[];
    control_refs: string[];
  }>;
  security_controls: Array<{
    id: string;
    name: string;
    control_type: string;
    status: string;
    protected_refs: string[];
  }>;
  idps_pipelines: Array<{
    id: string;
    name: string;
    sensor_ecu_refs: string[];
    correlator_ecu_ref?: string | null;
    upload_ecu_ref?: string | null;
    event_flow_refs: string[];
    upload_flow_refs: string[];
    sensor_traces: Array<{
      sensor_ecu_ref: string;
      event_flow_refs: string[];
      correlator_ecu_ref?: string | null;
      upload_flow_refs: string[];
      upload_ecu_ref?: string | null;
      reaches_correlator: boolean;
      reaches_upload: boolean;
    }>;
    all_sensors_traced_end_to_end: boolean;
    upload_disconnect_impact: {
      disconnected_upload_flows: string[];
      impacted_sensors: string[];
      impacted_assets: string[];
      impacted_goals: string[];
      impacted_objects: string[];
    };
  }>;
  issues: Array<{
    issue_type: string;
    severity: string;
    entity_id: string;
    message: string;
  }>;
  summary: {
    zone_count: number;
    boundary_count: number;
    rule_count: number;
    asset_count: number;
    flow_count: number;
    threat_count: number;
    goal_count: number;
    control_count: number;
    idps_count: number;
    issue_count: number;
  };
}

export interface V08ViewsPayload {
  pdu_nm?: PduNmReport;
  soa_instances?: SoaInstancesReport;
  ethernet_qos?: EthernetQosReport;
  diagnostics?: DiagnosticsReport;
  cybersecurity?: CybersecurityReport;
}

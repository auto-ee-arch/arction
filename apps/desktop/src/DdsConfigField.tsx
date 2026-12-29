import type {
  DdsDurability,
  DdsHistory,
  DdsReliability,
  NodeEntity,
} from "@arction/ui";
import {
  encodeQosDraft,
  parseDdsDraft,
  type DdsConfigDraft,
  type DdsTopicDraft,
} from "./serviceBindingCodec";

export function DdsConfigField({
  value,
  nodes,
  busy,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const draft = parseDdsDraft(value);
  const save = (next: DdsConfigDraft) => onChange(JSON.stringify(next));
  const updateTopic = (idx: number, patch: Partial<DdsTopicDraft>) =>
    save({ ...draft, topics: draft.topics.map((t, i) => (i === idx ? { ...t, ...patch } : t)) });
  return (
    <fieldset className="arction-subitems arction-service-config" disabled={busy}>
      <legend>DDS Configuration</legend>
      <div className="arction-socket-ep-row">
        <label>
          DDS Domain ID
          <input type="number" min="0" max="232" value={draft.domain_id} onChange={(e) => save({ ...draft, domain_id: e.target.value })} />
        </label>
      </div>
      {draft.topics.map((topic, ti) => (
        <fieldset key={ti} className="arction-subitems arction-service-config">
          <legend>Topic {ti + 1}</legend>
          <div className="arction-socket-ep-row">
            <label>
              Topic {ti + 1} Name
              <input type="text" value={topic.name} onChange={(e) => updateTopic(ti, { name: e.target.value })} />
            </label>
            <label>
              Topic {ti + 1} Type
              <input type="text" value={topic.type_name} onChange={(e) => updateTopic(ti, { type_name: e.target.value })} />
            </label>
            <label>
              Topic {ti + 1} Avg Mbps
              <input type="number" step="any" value={topic.avg_mbps} onChange={(e) => updateTopic(ti, { avg_mbps: e.target.value })} />
            </label>
            <label>
              Topic {ti + 1} Peak Mbps
              <input type="number" step="any" value={topic.peak_mbps} onChange={(e) => updateTopic(ti, { peak_mbps: e.target.value })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Topic ${ti + 1}`} onClick={() => save({ ...draft, topics: draft.topics.filter((_, i) => i !== ti) })}>
              ×
            </button>
          </div>
          <div className="arction-socket-ep-row">
            <label>
              Topic {ti + 1} Writer Reliability
              <select value={topic.qos.reliability} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, reliability: e.target.value as DdsReliability } })}>
                <option value="reliable">reliable</option>
                <option value="best_effort">best_effort</option>
              </select>
            </label>
            <label>
              Topic {ti + 1} Writer Durability
              <select value={topic.qos.durability} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, durability: e.target.value as DdsDurability } })}>
                <option value="volatile">volatile</option>
                <option value="transient_local">transient_local</option>
                <option value="transient">transient</option>
                <option value="persistent">persistent</option>
              </select>
            </label>
            <label>
              Topic {ti + 1} History
              <select value={topic.qos.history} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, history: e.target.value as "" | DdsHistory } })}>
                <option value="">(unset)</option>
                <option value="keep_last">keep_last</option>
                <option value="keep_all">keep_all</option>
              </select>
            </label>
            {topic.qos.history !== "keep_all" && (
              <label>
                Topic {ti + 1} Depth
                <input type="number" min="1" placeholder="optional" value={topic.qos.depth} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, depth: e.target.value } })} />
              </label>
            )}
            <label>
              Topic {ti + 1} Writer Deadline (ms)
              <input type="number" step="any" value={topic.qos.deadline_ms} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, deadline_ms: e.target.value } })} />
            </label>
            <label>
              Topic {ti + 1} Latency Budget (ms)
              <input type="number" step="any" value={topic.qos.latency_budget_ms} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, latency_budget_ms: e.target.value } })} />
            </label>
          </div>
          {topic.readers.map((reader, ri) => (
            <div key={ri} className="arction-socket-ep-row">
              <label>
                Topic {ti + 1} Reader {ri + 1} Node
                <select
                  value={reader.node}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) => (j === ri ? { ...r, node: e.target.value } : r)),
                    })
                  }
                >
                  <option value="">Select Node</option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} Reliability
                <select
                  value={reader.qos.reliability}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, reliability: e.target.value as DdsReliability } } : r,
                      ),
                    })
                  }
                >
                  <option value="reliable">reliable</option>
                  <option value="best_effort">best_effort</option>
                </select>
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} Durability
                <select
                  value={reader.qos.durability}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, durability: e.target.value as DdsDurability } } : r,
                      ),
                    })
                  }
                >
                  <option value="volatile">volatile</option>
                  <option value="transient_local">transient_local</option>
                  <option value="transient">transient</option>
                  <option value="persistent">persistent</option>
                </select>
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} History
                <select
                  value={reader.qos.history}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, history: e.target.value as "" | DdsHistory } } : r,
                      ),
                    })
                  }
                >
                  <option value="">(unset)</option>
                  <option value="keep_last">keep_last</option>
                  <option value="keep_all">keep_all</option>
                </select>
              </label>
              {reader.qos.history !== "keep_all" && (
                <label>
                  Topic {ti + 1} Reader {ri + 1} Depth
                  <input
                    type="number"
                    min="1"
                    placeholder="optional"
                    value={reader.qos.depth}
                    onChange={(e) =>
                      updateTopic(ti, {
                        readers: topic.readers.map((r, j) =>
                          j === ri ? { ...r, qos: { ...r.qos, depth: e.target.value } } : r,
                        ),
                      })
                    }
                  />
                </label>
              )}
              <label>
                Topic {ti + 1} Reader {ri + 1} Deadline (ms)
                <input
                  type="number"
                  step="any"
                  value={reader.qos.deadline_ms}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, deadline_ms: e.target.value } } : r,
                      ),
                    })
                  }
                />
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} Latency Budget (ms)
                <input
                  type="number"
                  step="any"
                  value={reader.qos.latency_budget_ms}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, latency_budget_ms: e.target.value } } : r,
                      ),
                    })
                  }
                />
              </label>
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                aria-label={`Remove Topic ${ti + 1} Reader ${ri + 1}`}
                onClick={() => updateTopic(ti, { readers: topic.readers.filter((_, j) => j !== ri) })}
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            onClick={() =>
              updateTopic(ti, {
                readers: [...topic.readers, { node: nodes[0]?.id ?? "", qos: encodeQosDraft(null) }],
              })
            }
          >
            + Add Reader QoS
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
        onClick={() =>
          save({
            ...draft,
            topics: [
              ...draft.topics,
              { name: "", type_name: "", qos: encodeQosDraft(null), readers: [], avg_mbps: "", peak_mbps: "" },
            ],
          })
        }
      >
        + Add DDS Topic
      </button>
    </fieldset>
  );
}

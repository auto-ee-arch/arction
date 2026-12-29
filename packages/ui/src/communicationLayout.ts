export {
  diagnosticPathHighlight,
  hasDiagnosticOverlayData,
  type DiagnosticNodeOverlay,
  type DiagnosticOverlayHighlight,
} from "./communication/diagnosticOverlay";
export {
  applyCommunicationHighlights,
  buildCommunicationGraph,
} from "./communication/buildGraph";
export { communicationPathHighlight } from "./communication/pathHighlight";
export { layoutCommunicationGraph } from "./communication/layoutGraph";
export { resolvePortId } from "./communication/ports";
export type {
  BusTapAnchor,
  CommunicationEdgeData,
  CommunicationFlowEdge,
  CommunicationFlowNode,
  CommunicationGraphInput,
  CommunicationGraphLayout,
  CommunicationLinkKind,
  CommunicationNodeData,
  DisplayPort,
  PortProtocolKind,
} from "./communication/types";

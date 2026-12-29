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
export {
  diagnosticEdgeStrokeColor,
  type BusTapAnchor,
  type CommunicationEdgeData,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
  type CommunicationGraphInput,
  type CommunicationGraphLayout,
  type CommunicationHighlight,
  type CommunicationLinkKind,
  type CommunicationNodeData,
  type DisplayPort,
  type PortProtocolKind,
} from "./communication/types";

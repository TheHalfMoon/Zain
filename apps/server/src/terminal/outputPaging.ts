// Shared server re-export of DeskGate bounded process output paging buffers (50 MB / 512 MB).
export {
  DeskGateOutputBuffer,
  DeskGateOutputBufferRegistry,
  MAX_PROCESS_WAIT_MS,
  MAX_SESSION_BUFFER_BYTES,
  MAX_SINGLE_LINE_BYTES,
  MAX_TOTAL_BUFFER_BYTES,
  type DeskGateOutputReadResult,
} from "@thehalfmoon/deskgate";

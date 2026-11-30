// Observed native stop/release mutation shape; synthetic values only.
export function nativeControlReceipt(action, result = {}) {
  return { id: `${action}-read-envelope`, ok: true, result: {
    dispatchId: "ctx_stage1", state: action === "stop" ? "succeeded" : "released",
    mutation: { requestId: `native-${action}-mutation`, replayed: false }, ...result,
  } };
}

// Deliberately valid raw rendering: this is a review prompt, not a violation.
export function pipeline(device) {
  return device.createRenderPipeline({});
}

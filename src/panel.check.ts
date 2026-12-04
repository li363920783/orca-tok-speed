// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
// The worker fetches magpie over the network, which check does not stub, so every scenario here
// lands on the "gateway down" state; the panel's own tests cover live rows.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  default: {}
})

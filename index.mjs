// The plugin's build entry (manifest "entry": "index.mjs"). AgentRadar's builder bundles this file; the code lives
// in src/plugin/entry.ts. Default export: the Lambda handler, runLambda(defineCommunityPlugin(...)).
export { default, handler } from "./src/plugin/entry.ts";

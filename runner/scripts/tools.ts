import { runTool } from "../src/tools/index.js";
const [root, name, json] = process.argv.slice(2);
console.log(JSON.stringify(runTool(root, name, JSON.parse(json)), null, 2));
// 编译脚本：solc 0.8.20，目标 EVM = paris（Jouleverse 链节点基于 geth 1.10.25，不支持 PUSH0）
const fs = require("fs");
const path = require("path");
const solc = require("solc");

function compile() {
  const dir = path.join(__dirname, "..", "contracts");
  const sources = {};
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".sol")) {
      sources[f] = { content: fs.readFileSync(path.join(dir, f), "utf8") };
    }
  }
  const input = {
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "paris",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) {
    console.error(errors.map((e) => e.formattedMessage).join("\n"));
    throw new Error("compile failed");
  }
  const warnings = (out.errors || []).filter((e) => e.severity === "warning");
  if (warnings.length) {
    console.log(warnings.map((e) => e.formattedMessage).join("\n"));
  }
  const artifacts = {};
  for (const [file, contracts] of Object.entries(out.contracts)) {
    for (const [name, c] of Object.entries(contracts)) {
      artifacts[name] = {
        abi: c.abi,
        bytecode: "0x" + c.evm.bytecode.object,
        deployedBytecode: "0x" + c.evm.deployedBytecode.object,
      };
    }
  }
  return artifacts;
}

module.exports = { compile };

if (require.main === module) {
  const a = compile();
  const outDir = path.join(__dirname, "..", "build");
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, art] of Object.entries(a)) {
    fs.writeFileSync(path.join(outDir, name + ".json"), JSON.stringify(art, null, 2));
  }
  console.log("compiled:", Object.keys(a).join(", "));
  for (const [name, art] of Object.entries(a)) {
    const size = (art.deployedBytecode.length - 2) / 2;
    console.log(`  ${name}: deployed ${size} bytes`);
  }
}

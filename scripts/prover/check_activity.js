const { spawn } = require("child_process");
const path = require("path");

const mergedScript = path.join(__dirname, "claim_rewards.js");
const args = [mergedScript, "activity", ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { stdio: "inherit" });

child.on("exit", (code) => {
    process.exit(code ?? 1);
});

child.on("error", (error) => {
    console.error(`Failed to run merged activity mode: ${error.message}`);
    process.exit(1);
});

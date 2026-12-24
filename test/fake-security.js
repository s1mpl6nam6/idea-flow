#!/usr/bin/env node
// Stands in for macOS's `security`, the command for the keychain.
const fs = require("fs"), file = process.env.FAKE_SESSIONS + "/keychain", all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
const a = process.argv[2] === "-i" ? fs.readFileSync(0, "utf8").trim().split(" ") : process.argv.slice(2), get = f => a[a.indexOf(f) + 1], who = get("-s") + "/" + get("-a");
if (a[0] === "add-generic-password") all[who] = get("-w");
else if (!all[who]) process.exit(44);
else if (a[0] === "find-generic-password") console.log(all[who]);
else delete all[who];
fs.writeFileSync(file, JSON.stringify(all));

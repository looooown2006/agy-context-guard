#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const UNINSTALL = args.has('--uninstall');
const NO_SKILL = args.has('--no-skill');

const home = os.homedir();
const installDir = path.join(home, '.gemini', 'config', 'agy-context-guard');
const installedHookPath = path.join(installDir, 'context-guard-hook.cjs');
const hookTargets = [
  path.join(home, '.gemini', 'config', 'hooks.json'),
  path.join(home, '.gemini', 'hooks.json'),
];
const skillDst = path.join(home, '.agents', 'skills', 'swarm-handoff', 'SKILL.md');

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeJson(filePath, obj) {
  if (DRY_RUN) {
    console.log(`[dry-run] write ${filePath}`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function installHookEntry(hooksFile) {
  const data = fs.existsSync(hooksFile) ? readJson(hooksFile) : {};
  const hooks = data.hooks && typeof data.hooks === 'object' ? data.hooks : {};
  const preList = Array.isArray(hooks.PreInvocation) ? hooks.PreInvocation : [];

  const filtered = preList.filter(
    (entry) =>
      !(
        entry &&
        Array.isArray(entry.hooks) &&
        entry.hooks.some((h) => String(h.command || '').includes('context-guard-hook.cjs'))
      )
  );

  if (UNINSTALL) {
    hooks.PreInvocation = filtered;
    data.hooks = hooks;
    if (fs.existsSync(hooksFile)) {
      writeJson(hooksFile, data);
      console.log(`Removed context-guard from ${hooksFile}`);
    }
    return;
  }

  filtered.push({
    hooks: [
      {
        type: 'command',
        command: `node "${installedHookPath}"`,
        timeout: 5,
      },
    ],
  });

  hooks.PreInvocation = filtered;
  data.hooks = hooks;
  writeJson(hooksFile, data);
  console.log(`Registered PreInvocation hook in ${hooksFile}`);
}

function main() {
  if (UNINSTALL) {
    for (const target of hookTargets) {
      installHookEntry(target);
    }
    if (!DRY_RUN && fs.existsSync(installedHookPath)) {
      fs.unlinkSync(installedHookPath);
      console.log(`Removed ${installedHookPath}`);
    }
    if (!NO_SKILL && !DRY_RUN && fs.existsSync(skillDst)) {
      fs.unlinkSync(skillDst);
      console.log(`Removed ${skillDst}`);
    }
    return;
  }

  const hookSrc = path.join(ROOT_DIR, 'context-guard-hook.cjs');
  if (DRY_RUN) {
    console.log(`[dry-run] copy ${hookSrc} -> ${installedHookPath}`);
  } else {
    fs.mkdirSync(installDir, { recursive: true });
    fs.copyFileSync(hookSrc, installedHookPath);
    console.log(`Installed hook script to ${installedHookPath}`);
  }

  installHookEntry(hookTargets[0]);
  if (fs.existsSync(hookTargets[1])) {
    installHookEntry(hookTargets[1]);
  }

  if (!NO_SKILL) {
    const skillSrc = path.join(ROOT_DIR, 'skills', 'swarm-handoff', 'SKILL.md');
    if (DRY_RUN) {
      console.log(`[dry-run] copy ${skillSrc} -> ${skillDst}`);
    } else {
      fs.mkdirSync(path.dirname(skillDst), { recursive: true });
      fs.copyFileSync(skillSrc, skillDst);
      console.log(`Installed swarm-handoff skill to ${skillDst}`);
    }
  }
}

main();

#!/usr/bin/env node
/**
 * Release & security verification script for Kindred (Thoughtful Gift Brainstormer).
 * Uses only Node.js built-ins so it can run in any CI or local environment.
 *
 * Usage:
 *   node scripts/verify-release.mjs [options]
 *
 * Options:
 *   --static-only          Run static security, Tauri-guard, and copy checks (default if no flags)
 *   --check-dist           Verify built dist/ output exists and passes bundle hygiene checks
 *   --artifacts <dir>      Compute SHA-256 checksums for native installers in <dir>
 *   --verify-urls <file>   Verify published URLs & optional SHA-256 checksums from JSON manifest
 *   --json                 Print machine-readable JSON report
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const APP_ROOT = resolve(__dirname, '..');

const HONEST_DISCLOSURE_SNIPPET =
  'Ideas come from our built-in library and the details you enter.';

const ARTIFACT_EXTENSIONS = new Set([
  '.apk',
  '.aab',
  '.ipa',
  '.dmg',
  '.msi',
  '.exe',
  '.deb',
  '.AppImage',
  '.gz',
]);

const FORBIDDEN_PATTERNS = [
  { name: 'eval()', regex: /\beval\s*\(/g },
  { name: 'new Function()', regex: /\bnew\s+Function\s*\(/g },
  { name: 'innerHTML assignment', regex: /\.innerHTML\s*=/g },
  { name: 'outerHTML assignment', regex: /\.outerHTML\s*=/g },
  { name: 'insertAdjacentHTML()', regex: /\.insertAdjacentHTML\s*\(/g },
  { name: 'document.write()', regex: /\bdocument\.write(?:ln)?\s*\(/g },
  { name: 'dangerouslySetInnerHTML', regex: /dangerouslySetInnerHTML/g },
  { name: 'lorem ipsum placeholder', regex: /lorem\s+ipsum/gi },
  {
    name: 'hardcoded secret/token pattern',
    regex: /(?:api_key|apikey|secret_key|private_key|password)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/gi,
  },
];

function walkFiles(dir, extensions) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'dist' || entry.name === '.git') {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, extensions));
    } else if (!extensions || extensions.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results;
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function runStaticChecks() {
  const findings = [];
  const srcFiles = walkFiles(join(APP_ROOT, 'src'), new Set(['.ts', '.tsx', '.js', '.mjs', '.css', '.html']));
  const rustFiles = walkFiles(join(APP_ROOT, 'src-tauri', 'src'), new Set(['.rs']));
  const allFiles = [...srcFiles, ...rustFiles];

  let foundDisclosure = false;

  for (const file of allFiles) {
    const rel = relative(APP_ROOT, file);
    const content = readFileSync(file, 'utf8');

    if (content.includes(HONEST_DISCLOSURE_SNIPPET)) {
      foundDisclosure = true;
    }

    for (const rule of FORBIDDEN_PATTERNS) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(content)) {
        findings.push({ severity: 'FAIL', file: rel, message: `Forbidden pattern detected: ${rule.name}` });
      }
    }

    // Ensure @tauri-apps static imports are not placed in browser startup modules outside platform.ts
    if (file.endsWith('.ts') && rel !== join('src', 'platform.ts')) {
      const staticTauriImport = /^\s*import\s+.*['"]@tauri-apps\//m;
      if (staticTauriImport.test(content)) {
        findings.push({
          severity: 'FAIL',
          file: rel,
          message: 'Static @tauri-apps import outside src/platform.ts breaks standalone web compatibility.',
        });
      }
    }
  }

  if (!foundDisclosure) {
    findings.push({
      severity: 'FAIL',
      file: 'src/',
      message: 'Honest-limits disclosure copy not found in src/.',
    });
  }

  return {
    name: 'static-security-and-hygiene',
    status: findings.some((f) => f.severity === 'FAIL') ? 'FAIL' : 'PASS',
    filesScanned: allFiles.length,
    findings,
  };
}

function runDistChecks() {
  const distDir = join(APP_ROOT, 'dist');
  const indexHtml = join(distDir, 'index.html');
  if (!existsSync(indexHtml)) {
    return {
      name: 'dist-bundle',
      status: 'OPEN_GATE',
      message: 'dist/index.html not found. Run `npm run build` first.',
    };
  }
  const html = readFileSync(indexHtml, 'utf8');
  const assets = walkFiles(distDir, new Set(['.js', '.css', '.html']));
  const sizeBytes = assets.reduce((acc, f) => acc + statSync(f).size, 0);
  return {
    name: 'dist-bundle',
    status: html.includes('<div id="app">') ? 'PASS' : 'FAIL',
    assetCount: assets.length,
    totalBytes: sizeBytes,
  };
}

function runArtifactChecks(artifactsDir) {
  const resolved = resolve(artifactsDir);
  if (!existsSync(resolved)) {
    return {
      name: 'release-artifacts',
      status: 'OPEN_GATE',
      message: `Artifacts directory not found: ${resolved}`,
      artifacts: [],
    };
  }
  const files = walkFiles(resolved, ARTIFACT_EXTENSIONS);
  const artifacts = files.map((file) => ({
    file: relative(resolved, file),
    bytes: statSync(file).size,
    sha256: sha256File(file),
  }));

  const expectedPlatforms = {
    android: artifacts.some((a) => a.file.endsWith('.apk') || a.file.endsWith('.aab')),
    ios: artifacts.some((a) => a.file.endsWith('.ipa')),
    macos: artifacts.some((a) => a.file.endsWith('.dmg') || a.file.endsWith('.app.tar.gz')),
    windows: artifacts.some((a) => a.file.endsWith('.msi') || a.file.endsWith('.exe')),
  };

  const missingPlatforms = Object.entries(expectedPlatforms)
    .filter(([, present]) => !present)
    .map(([name]) => name);

  return {
    name: 'release-artifacts',
    status: missingPlatforms.length === 0 && artifacts.length > 0 ? 'PASS' : 'OPEN_GATE',
    artifacts,
    missingPlatforms,
  };
}

async function runUrlVerification(manifestPath) {
  const resolved = resolve(manifestPath);
  if (!existsSync(resolved)) {
    return {
      name: 'published-urls',
      status: 'OPEN_GATE',
      message: `URL manifest not found: ${resolved}`,
      results: [],
    };
  }
  const entries = JSON.parse(readFileSync(resolved, 'utf8'));
  const results = [];
  let hasFailure = false;

  for (const entry of entries) {
    try {
      const response = await fetch(entry.url);
      const buffer = Buffer.from(await response.arrayBuffer());
      const actualSha256 = createHash('sha256').update(buffer).digest('hex');
      const checksumOk = !entry.sha256 || entry.sha256.toLowerCase() === actualSha256;
      const ok = response.ok && checksumOk;
      if (!ok) hasFailure = true;
      results.push({
        label: entry.label,
        url: entry.url,
        httpStatus: response.status,
        bytes: buffer.length,
        sha256: actualSha256,
        checksumOk,
        status: ok ? 'PASS' : 'FAIL',
      });
    } catch (error) {
      hasFailure = true;
      results.push({
        label: entry.label,
        url: entry.url,
        status: 'FAIL',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    name: 'published-urls',
    status: hasFailure ? 'FAIL' : 'PASS',
    results,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const checkDist = args.includes('--check-dist');
  const artifactsIdx = args.indexOf('--artifacts');
  const urlsIdx = args.indexOf('--verify-urls');

  const report = {
    timestamp: new Date().toISOString(),
    appRoot: APP_ROOT,
    checks: [],
  };

  report.checks.push(runStaticChecks());
  if (checkDist) report.checks.push(runDistChecks());
  if (artifactsIdx !== -1 && args[artifactsIdx + 1]) {
    report.checks.push(runArtifactChecks(args[artifactsIdx + 1]));
  }
  if (urlsIdx !== -1 && args[urlsIdx + 1]) {
    report.checks.push(await runUrlVerification(args[urlsIdx + 1]));
  }

  const failed = report.checks.some((c) => c.status === 'FAIL');

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Kindred Release Verification (${report.timestamp})`);
    for (const check of report.checks) {
      console.log(`- [${check.status}] ${check.name}`);
      if (check.filesScanned !== undefined) {
        console.log(`  Scanned ${check.filesScanned} source files`);
      }
      if (check.findings?.length) {
        for (const f of check.findings) {
          console.log(`  ${f.severity}: ${f.file} — ${f.message}`);
        }
      }
      if (check.message) console.log(`  ${check.message}`);
      if (check.artifacts?.length) {
        for (const a of check.artifacts) {
          console.log(`  ${a.file} (${a.bytes} B) sha256=${a.sha256}`);
        }
      }
      if (check.missingPlatforms?.length) {
        console.log(`  Open gate — missing platform packages: ${check.missingPlatforms.join(', ')}`);
      }
      if (check.results?.length) {
        for (const r of check.results) {
          console.log(`  [${r.status}] ${r.label}: ${r.url} (HTTP ${r.httpStatus ?? 'ERR'}, sha256=${r.sha256 ?? 'n/a'})`);
        }
      }
    }
  }

  process.exit(failed ? 1 : 0);
}

main();

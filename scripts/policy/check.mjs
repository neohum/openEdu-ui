#!/usr/bin/env node
// 대상 저장소의 정책 사본·생성 파일 일치 여부와 정본 밖 가격·포인트 리터럴·금지 문구 패턴 누출을 검사한다.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, formatKR, generate, validatePolicy } from './generate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_TARGETS_PATH = path.resolve(__dirname, './targets.json');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage']);

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function isTestFile(posixRelPath) {
  const base = path.posix.basename(posixRelPath);
  return (
    base.endsWith('_test.go') ||
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(base)
  );
}

function compileGlob(str) {
  let out = '';
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '*') {
      if (str[i + 1] === '*') {
        if (str[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      const parts = [];
      let partStart = j;
      while (j < str.length && depth > 0) {
        if (str[j] === '{') depth += 1;
        else if (str[j] === '}') {
          depth -= 1;
          if (depth === 0) {
            parts.push(str.slice(partStart, j));
            break;
          }
        } else if (str[j] === ',' && depth === 1) {
          parts.push(str.slice(partStart, j));
          partStart = j + 1;
        }
        j += 1;
      }
      if (depth === 0 && parts.length > 0) {
        out += `(?:${parts.map(compileGlob).join('|')})`;
        i = j + 1;
        continue;
      }
      out += '\\{';
      i += 1;
      continue;
    }
    if (/[.+^$()|[\]{}\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

/** 간단한 glob 패턴(*.go, src/**\/*.{ts,tsx,json}, public/legal/** 등)을 정규식으로 변환한다. */
export function globToRegExp(glob) {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  return new RegExp(`^${compileGlob(normalized)}$`);
}

function walkFiles(rootDir, currentDir = rootDir, acc = []) {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(rootDir, path.join(currentDir, entry.name), acc);
    } else if (entry.isFile()) {
      const abs = path.join(currentDir, entry.name);
      acc.push(toPosix(path.relative(rootDir, abs)));
    }
  }
  return acc;
}

function buildLiteralMatchers(literals) {
  const matchers = [];
  for (const lit of literals) {
    const num = Number(lit);
    const variants = new Set([String(lit)]);
    if (Number.isFinite(num)) {
      variants.add(formatKR(num));
    }
    for (const token of variants) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 정수/콤마 표기 숫자 토큰 전체만 잡는다(예: 9900 이 99000·19900 에 오탐되지 않게, 66,000P·9,900원·price: 9900, 은 탐지).
      const re = new RegExp(`(?<![0-9A-Za-z_])(?<!\\d[,\\.])(${escaped})(?![0-9_])(?!,\\d)(?!(?:[A-OQ-Za-z]|P[A-Za-z]))`, 'g');
      matchers.push({ literal: lit, token, re });
    }
  }
  return matchers;
}

function mergePatterns(defaultPatterns, targetPatterns) {
  const bySource = new Map();
  for (const item of [...defaultPatterns, ...targetPatterns]) {
    if (!item || typeof item.re !== 'string' || item.re.length === 0) {
      throw new Error(`유효하지 않은 스캔 패턴입니다: ${JSON.stringify(item)}`);
    }
    bySource.set(item.re, item);
  }
  return Array.from(bySource.values());
}

function buildPatternMatchers(patterns) {
  const matchers = [];
  for (const item of patterns) {
    const why = typeof item.why === 'string' && item.why.trim() !== ''
      ? item.why.trim()
      : '금지된 문구 패턴이 감지되었습니다';
    let re;
    try {
      re = new RegExp(item.re);
    } catch (err) {
      throw new Error(`잘못된 정규식 패턴(${item.re}): ${err.message}`);
    }
    matchers.push({ source: item.re, why, re });
  }
  return matchers;
}

export function loadTargetsConfig(targetsPath = DEFAULT_TARGETS_PATH) {
  const parsed = JSON.parse(readFileSync(targetsPath, 'utf8'));
  return {
    targets: parsed.targets || {},
    defaultPatterns: Array.isArray(parsed.defaultPatterns) ? parsed.defaultPatterns : [],
  };
}

export function loadTargets(targetsPath = DEFAULT_TARGETS_PATH) {
  return loadTargetsConfig(targetsPath).targets;
}

/**
 * 단일 대상 저장소의 정책 일관성과 리터럴·문구 패턴 누출을 검사한다.
 * @param {{ repoRoot: string, targetName?: string, target?: object, defaultPatterns?: Array<{re: string, why: string}>, canonicalPath?: string|null, targetsPath?: string }} params
 */
export function checkRepo({
  repoRoot,
  targetName,
  target,
  defaultPatterns,
  canonicalPath = null,
  targetsPath = DEFAULT_TARGETS_PATH,
}) {
  const absRepo = path.resolve(repoRoot);
  const config = (!target || defaultPatterns === undefined) && targetsPath
    ? loadTargetsConfig(targetsPath)
    : { targets: {}, defaultPatterns: [] };
  const resolvedTarget = target || config.targets[targetName];
  if (!resolvedTarget) {
    throw new Error(`알 수 없는 대상 이름입니다: ${targetName}`);
  }
  const resolvedDefaultPatterns = Array.isArray(defaultPatterns)
    ? defaultPatterns
    : config.defaultPatterns;

  const notes = [];
  const errors = [];
  const literalHits = [];
  const patternHits = [];

  // 1. 사본(vendored) 확인 및 정본(canonical) 대조
  const vendoredRel = toPosix(resolvedTarget.vendored);
  const vendoredAbs = path.join(absRepo, resolvedTarget.vendored);
  let vendoredPolicy = null;
  let vendoredRaw = null;

  if (!existsSync(vendoredAbs)) {
    errors.push(`사본 파일이 없습니다: ${vendoredRel}`);
  } else {
    vendoredRaw = readFileSync(vendoredAbs, 'utf8');
    try {
      vendoredPolicy = JSON.parse(vendoredRaw);
      validatePolicy(vendoredPolicy);
    } catch (err) {
      errors.push(`사본 JSON 구문 또는 정책 검증 실패(${vendoredRel}): ${err.message}`);
      vendoredPolicy = null;
    }

    if (canonicalPath) {
      const absCanonical = path.resolve(canonicalPath);
      if (!existsSync(absCanonical)) {
        notes.push(`정본 비교 생략: 지정한 정본 파일이 없습니다(${absCanonical})`);
      } else {
        const canonicalRaw = readFileSync(absCanonical, 'utf8');
        const canonicalPolicy = JSON.parse(canonicalRaw);
        const expectedCanonical = canonicalJson(canonicalPolicy);
        if (vendoredRaw !== expectedCanonical) {
          errors.push(`사본 불일치: ${vendoredRel} 이 정본(${absCanonical})과 다릅니다`);
        }
      }
    } else {
      notes.push('정본 비교 생략: --canonical 경로가 지정되지 않았습니다');
    }
  }

  // 2. 생성 파일(generated) 일치 여부 확인
  const generatedList = Array.isArray(resolvedTarget.generated) ? resolvedTarget.generated : [];
  if (vendoredPolicy) {
    for (const item of generatedList) {
      const genRel = toPosix(item.path);
      const genAbs = path.join(absRepo, item.path);
      const expected = generate(vendoredPolicy, { lang: item.lang, pkg: item.pkg });
      if (!existsSync(genAbs)) {
        errors.push(`생성 파일이 없습니다: ${genRel}`);
        continue;
      }
      const actual = readFileSync(genAbs, 'utf8');
      if (actual !== expected) {
        errors.push(`생성 파일 불일치(재생성 필요): ${genRel}`);
      }
    }
  }

  // 3. 정본·생성 파일 바깥의 가격·포인트 리터럴 및 금지 문구 패턴 스캔
  const scan = resolvedTarget.scan || { paths: [], literals: [] };
  const scanPaths = Array.isArray(scan.paths) ? scan.paths : [];
  const scanLiterals = Array.isArray(scan.literals) ? scan.literals : [];
  const scanPatterns = Array.isArray(scan.patterns) ? scan.patterns : [];
  const scanExclude = Array.isArray(scan.exclude) ? scan.exclude : [];
  const includeTests = Boolean(scan.includeTests);

  const effectivePatterns = scanPaths.length > 0
    ? mergePatterns(resolvedDefaultPatterns, scanPatterns)
    : [];

  if (scanPaths.length > 0 && (scanLiterals.length > 0 || effectivePatterns.length > 0)) {
    const excludeSet = new Set([vendoredRel, ...generatedList.map((g) => toPosix(g.path))]);
    const excludeRegexes = scanExclude.map(globToRegExp);
    const globRegexes = scanPaths.map(globToRegExp);
    const literalMatchers = buildLiteralMatchers(scanLiterals);
    const patternMatchers = buildPatternMatchers(effectivePatterns);
    const allFiles = walkFiles(absRepo);

    for (const relFile of allFiles) {
      if (excludeSet.has(relFile)) continue;
      if (excludeRegexes.some((re) => re.test(relFile))) continue;
      if (!includeTests && isTestFile(relFile)) continue;
      if (!globRegexes.some((re) => re.test(relFile))) continue;

      const content = readFileSync(path.join(absRepo, relFile), 'utf8');
      const lines = content.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx];
        const lineNo = idx + 1;
        const snippet = lineText.trim().slice(0, 120);

        if (literalMatchers.length > 0) {
          const seenOnLine = new Set();
          for (const m of literalMatchers) {
            m.re.lastIndex = 0;
            let match;
            while ((match = m.re.exec(lineText)) !== null) {
              const key = `${lineNo}:${match.index}:${match[1]}`;
              if (seenOnLine.has(key)) continue;
              seenOnLine.add(key);
              literalHits.push({
                file: relFile,
                line: lineNo,
                literal: m.literal,
                matched: match[1],
                snippet,
              });
            }
          }
        }

        if (patternMatchers.length > 0) {
          for (const pm of patternMatchers) {
            const match = pm.re.exec(lineText);
            if (!match) continue;
            patternHits.push({
              file: relFile,
              line: lineNo,
              pattern: pm.source,
              matched: match[0],
              why: pm.why,
              snippet,
            });
          }
        }
      }
    }

    for (const hit of literalHits) {
      errors.push(`리터럴 누출: ${hit.file}:${hit.line} — "${hit.matched}" (${hit.snippet})`);
    }
    for (const hit of patternHits) {
      errors.push(`금지 문구 패턴: ${hit.file}:${hit.line} — "${hit.matched}" · ${hit.why} (${hit.snippet})`);
    }
  }

  return {
    ok: errors.length === 0,
    targetName: targetName || '(직접 지정)',
    repoRoot: absRepo,
    notes,
    errors,
    literalHits,
    patternHits,
  };
}

function parseArgs(argv) {
  const opts = {
    repoRoot: null,
    targetName: null,
    canonicalPath: null,
    targetsPath: DEFAULT_TARGETS_PATH,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') opts.repoRoot = argv[++i];
    else if (arg === '--target') opts.targetName = argv[++i];
    else if (arg === '--canonical') opts.canonicalPath = argv[++i];
    else if (arg === '--targets') opts.targetsPath = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log('사용법: node tools/policy/check.mjs --repo <저장소루트> --target <대상이름> [--canonical <정본.json>] [--targets <targets.json>]');
      process.exit(0);
    } else {
      throw new Error(`알 수 없는 인자입니다: ${arg}`);
    }
  }
  if (!opts.repoRoot || !opts.targetName) {
    throw new Error('--repo 와 --target 인자가 모두 필요합니다');
  }
  return opts;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectRun()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = checkRepo(opts);
    for (const note of result.notes) {
      console.log(`[참고] ${note}`);
    }
    if (result.ok) {
      console.log(`[통과] ${result.targetName} 정책 검사 통과 (${result.repoRoot})`);
      process.exit(0);
    } else {
      console.error(`[실패] ${result.targetName} 정책 검사에서 ${result.errors.length}건의 문제를 발견했습니다:`);
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
  } catch (err) {
    console.error(`[오류] 정책 검사 실행 실패: ${err.message}`);
    process.exit(1);
  }
}

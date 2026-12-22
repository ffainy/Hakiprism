import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST_DIR = join(ROOT, 'dist');
const SIDECAR_PUBLIC_DIR = join(ROOT, 'sidecars', 'prism', 'public');
const BASE_CSS_PATH = join(ROOT, 'src', 'ui', 'styles', 'base.css');

function escapeInlineScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

async function build() {
  mkdirSync(DIST_DIR, { recursive: true });
  mkdirSync(SIDECAR_PUBLIC_DIR, { recursive: true });

  const cssRaw = readFileSync(BASE_CSS_PATH, 'utf8');
  const cssResult = await esbuild.transform(cssRaw, {
    loader: 'css',
    minify: true,
    target: 'chrome120',
  });
  const cssCode = cssResult.code;

  // 1. Build Sidecar bundle (AUX_PANE static files)
  await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'ui', 'entry-sidecar.tsx')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    minify: true,
    sourcemap: false,
    jsx: 'automatic',
    jsxImportSource: 'preact',
    outfile: join(SIDECAR_PUBLIC_DIR, 'app.js'),
  });

  writeFileSync(join(SIDECAR_PUBLIC_DIR, 'styles.css'), cssCode, 'utf8');

  const sidecarHtml = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Hakiprism</title>
  <script src="/preload.js"></script>
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <div id="root"></div>
  <script src="/app.js"></script>
</body>
</html>
`;
  writeFileSync(join(SIDECAR_PUBLIC_DIR, 'index.html'), sidecarHtml, 'utf8');

  // 2. Build MCP App single-file HTML (global / inline view)
  const mcpBuild = await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'ui', 'entry-mcp.tsx')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    minify: true,
    sourcemap: false,
    jsx: 'automatic',
    jsxImportSource: 'preact',
  });

  const mcpJs = mcpBuild.outputFiles[0]?.text ?? '';
  const mcpHtml = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Hakiprism</title>
  <style>${escapeInlineStyle(cssCode)}</style>
</head>
<body>
  <div id="root"></div>
  <script>${escapeInlineScript(mcpJs)}</script>
</body>
</html>
`;

  const mcpOutPath = join(DIST_DIR, 'mcp-app.html');
  writeFileSync(mcpOutPath, mcpHtml, 'utf8');

  const mcpKb = (Buffer.byteLength(mcpHtml, 'utf8') / 1024).toFixed(1);
  const sidecarKb = (
    (Buffer.byteLength(readFileSync(join(SIDECAR_PUBLIC_DIR, 'app.js')), 'utf8') +
      Buffer.byteLength(cssCode, 'utf8')) /
    1024
  ).toFixed(1);

  console.log(`[hakiprism] built successfully:`);
  console.log(`  - Sidecar UI: sidecars/prism/public/ (${sidecarKb} KB)`);
  console.log(`  - MCP App:    dist/mcp-app.html (${mcpKb} KB)`);
}

build().catch((err) => {
  console.error('[hakiprism] build failed:', err);
  process.exit(1);
});

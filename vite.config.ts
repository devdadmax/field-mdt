import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { build as esbuild } from 'esbuild';
import { defineConfig, type Plugin } from 'vite';

const root = resolve(import.meta.dirname, 'src/client');
const outDir = resolve(import.meta.dirname, 'dist');

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    if ((await stat(full)).isDirectory()) out.push(...(await listFiles(full)));
    else out.push(full);
  }
  return out;
}

/** "/index.html" is served at "/", "/dispatch.html" at "/dispatch". */
const servedPath = (file: string): string => {
  const path = `/${relative(outDir, file).split(sep).join('/')}`;
  if (path === '/index.html') return '/';
  return path.endsWith('.html') ? path.slice(0, -'.html'.length) : path;
};

/**
 * Builds the service worker after the app, so it can precache the exact
 * hashed files of this build. The build id changes whenever any of them do,
 * which is what makes the browser install the new worker.
 */
function serviceWorker(): Plugin {
  return {
    name: 'field-mdt-service-worker',
    apply: 'build',
    async closeBundle() {
      const files = (await listFiles(outDir)).filter(
        (f) => !f.endsWith('sw.js') && !f.endsWith('_headers') && !f.endsWith('.map'),
      );
      const hash = createHash('sha256');
      for (const file of files.sort()) {
        hash.update(file);
        hash.update(await readFile(file));
      }
      const buildId = hash.digest('hex').slice(0, 12);
      const precache = files.map(servedPath).sort();
      const result = await esbuild({
        entryPoints: [resolve(root, 'sw.ts')],
        bundle: true,
        format: 'iife',
        target: 'es2022',
        minify: true,
        write: false,
        define: {
          __PRECACHE__: JSON.stringify(precache),
          __BUILD_ID__: JSON.stringify(buildId),
        },
      });
      const [output] = result.outputFiles;
      if (!output) throw new Error('service worker build produced no output');
      await writeFile(join(outDir, 'sw.js'), output.text);
    },
  };
}

export default defineConfig({
  root,
  publicDir: resolve(import.meta.dirname, 'public'),
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        mdt: resolve(root, 'index.html'),
        dispatch: resolve(root, 'dispatch.html'),
        demo: resolve(root, 'demo.html'),
        notFound: resolve(root, '404.html'),
      },
    },
  },
  plugins: [serviceWorker()],
});

import { defineConfig, loadEnv } from 'vite';
import { readFileSync } from 'node:fs';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.VITE_REALTIME_BASE_URL || 'http://127.0.0.1:3000';
  const changeOrigin = !target.includes('127.0.0.1') && !target.includes('localhost');

  return {
    plugins: [
      {
        name: 'document-header',
        transformIndexHtml(html) {
          html = html.replace(
            '<!-- document-header -->',
            readFileSync(new URL('./src/document-header.html', import.meta.url), 'utf8'),
          );
          let tags =
            '<link rel="apple-touch-icon" href="/icon-192.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="MK-NET">';
          if (!html.includes('rel="manifest"')) tags += '<link rel="manifest" href="/manifest.webmanifest">';
          if (!html.includes('name="theme-color"')) tags += '<meta name="theme-color" content="#0017c1">';
          return html.replace('</head>', tags + '</head>');
        },
      },
    ],
    root: 'src',
    envDir: process.cwd(),
    build: {
      outDir: '../dist',
      emptyOutDir: true,
      minify: false,
      rollupOptions: {
        input: {
          monitor: 'src/index.html',
          about: 'src/about/index.html',
          api: 'src/api-docs/index.html',
          participate: 'src/participate/index.html',
          account: 'src/account/index.html',
          newStation: 'src/account/stations/new/index.html',
        },
      },
    },
    server: {
      proxy: {
        '/v1/': { target, ws: true, changeOrigin },
        '/healthz': { target, changeOrigin },
        '/metrics': { target, changeOrigin },
      },
    },
  };
});

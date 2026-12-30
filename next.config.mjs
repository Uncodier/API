import nextra from 'nextra'
import pkg from 'workflow/next'
const { withWorkflow } = pkg
import { getNextJsCorsConfig } from './cors.config.js'
import { createRequire } from 'module'
import { readFileSync } from 'node:fs'
const require = createRequire(import.meta.url)
require('./scripts/check-production-supabase.cjs').checkProductionSupabase(process.env)
// Match the exact source allowlist without importing any server/TypeScript module
// during Next configuration. A narrow list prevents shipping secrets or the full repo.
const harnessReference = readFileSync(new URL('./src/lib/services/harness-diagnostics/reference.ts', import.meta.url), 'utf8')
const harnessSourceFiles = [...harnessReference.matchAll(/^  \w+: '((?:src|supabase)\/[^']+)',?$/gm)].map(match => `./${match[1]}`)
const canvasAudioFiles = ['./build/canvas-audio/ffmpeg', './build/canvas-audio/ffprobe', './build/canvas-audio/COPYING.LGPLv2.1']
// Only reviewed recovery copies, never the entire mixed-project migration directory.
const migrationRecoveryFiles = JSON.parse(readFileSync(new URL('./src/lib/services/apps-platform/migration-restoration-archives.json', import.meta.url), 'utf8')).map(entry => `./${entry.archive}`)

const withNextra = nextra({
  contentDirBasePath: '/',
  defaultShowCopyCode: true,
  staticImage: true,
  mdxOptions: {
    remarkPlugins: [],
    rehypePlugins: []
  }
})

// Obtener la configuración CORS y loggear para depuración
console.log('[NEXT-CONFIG] Cargando configuración CORS desde cors.config.js');
const corsConfig = getNextJsCorsConfig();
console.log(`[NEXT-CONFIG] Configuración CORS cargada con ${corsConfig.length} entradas`);

// You can include other Next.js configuration options here, in addition to Nextra settings:
const nextraConfig = withNextra({
  reactStrictMode: true,
  transpilePackages: ['@breezystack/lamejs'],
  experimental: {
    // Custom Webpack hooks disable the build worker by default. Release the
    // compiler's memory before TypeScript runs instead of retaining both heaps.
    webpackBuildWorker: true,
    webpackMemoryOptimizations: true,
    serverActions: {
      allowedOrigins: ['localhost:3000', 'localhost:3001', '192.168.87.25:3001', '192.168.87.34:3001', '192.168.87.64:3001', '192.168.87.79:3001', '192.168.0.62:3000', '192.168.0.62:3001', '192.168.0.62:3456', '192.168.0.62:7233', 'localhost:3456']
    }
  },
  // Force Vercel's file tracer to ship openai/zod/zod-to-json-schema (and companion deps) with any route that
  // might transitively need them. We use a broad `**` glob because Vercel's build pipeline sometimes externalizes
  // zod/openai at runtime in chunks (observed as `Cannot find module 'zod'` from `chunks/*.js` under
  // `/.well-known/workflow/v1/step`) even when webpack bundles them locally. Including these modules via NFT
  // guarantees they are shipped inside the lambda filesystem regardless of bundling decisions.
  outputFileTracingIncludes: {
    '/*': [
      './src/app/api/agents/tools/read_document/*.cjs',
      './node_modules/unpdf/package.json',
      './node_modules/unpdf/dist/**/*',
    ],
    '/api/robots/instance/assistant/screen': [...canvasAudioFiles, './src/lib/canvas/module-art/*.webp'],
    '/api/robots/instance/assistant': [...harnessSourceFiles, './src/skills/*/SKILL.md', ...canvasAudioFiles, './src/lib/canvas/module-art/*.webp'],
    '/api/cron/requirements-apps': [...harnessSourceFiles, ...migrationRecoveryFiles, './src/skills/*/SKILL.md'],
    '/api/skills/system': ['./src/skills/*/SKILL.md'],
    '**/.well-known/workflow/v1/step': [
      './src/skills/*/SKILL.md',
      ...harnessSourceFiles,
      ...migrationRecoveryFiles,
      './node_modules/openai/**/*',
      './node_modules/zod/**/*',
      './node_modules/zod-to-json-schema/**/*',
      './node_modules/@vercel/sandbox/**/*',
    ],
    '**/.well-known/workflow/v1/flow': [
      './node_modules/openai/**/*',
      './node_modules/zod/**/*',
      './node_modules/zod-to-json-schema/**/*',
      './node_modules/@vercel/sandbox/**/*',
    ],
  },
  typescript: {
    // Production builds must fail when TypeScript reports errors.
    ignoreBuildErrors: false,
  },
  // Configuración para imágenes optimizadas
  images: {
    // Desactivar la optimización de imágenes en desarrollo para evitar advertencias de Sharp
    unoptimized: process.env.NODE_ENV === 'development',
  },
  // Exclude problematic packages from server bundle (Next.js 16 feature)
  // This prevents Next.js from bundling these packages and their test files
  serverExternalPackages: [
    'why-is-node-running',
    'thread-stream',
    'imapflow',
    'pino',
    'composio-core',
    '@supabase/supabase-js',
    // Keep undici unbundled so workflow's Agent and fetch share one class instance.
    'undici',
  ],
  
  // Configuración adicional para CSS Modules
  webpack: (config, { dev, isServer, webpack }) => {
    // Solución para suprimir las advertencias de binarios precompilados
    if (dev) {
      // Configurar Webpack para mostrar solo errores, no advertencias
      config.infrastructureLogging = {
        level: 'error'
      };
    }
    
    // Exclude test files and problematic modules from node_modules
    config.resolve = config.resolve || {};
    config.resolve.alias = config.resolve.alias || {};
    
    // Ignore test files and development-only modules
    config.resolve.alias['why-is-node-running'] = false;
    
    // Add IgnorePlugin to exclude test files from node_modules
    config.plugins = config.plugins || [];
    
    // Ignore test files in thread-stream package
    // webpack is available in the webpack config context
    const { IgnorePlugin } = webpack;
    config.plugins.push(
      new IgnorePlugin({
        resourceRegExp: /^\.\/test\//,
        contextRegExp: /thread-stream/,
      }),
      new IgnorePlugin({
        resourceRegExp: /why-is-node-running/,
      }),
      // Ignore all test files in node_modules
      new IgnorePlugin({
        checkResource(resource, context) {
          // Ignore test files in node_modules
          if (context.includes('node_modules')) {
            if (resource.includes('.test.') || resource.includes('/test/')) {
              return true;
            }
          }
          return false;
        },
      })
    );
    
    return config;
  },
  // Configuración de rutas de API
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: '/api/:path*',
      },
      {
        source: '/record',
        destination: '/api/visitors/record',
      },
    ]
  },
  async redirects() {
    return [
      { source: '/first-steps', destination: '/get-started', permanent: true },
      { source: '/first-steps/:path*', destination: '/get-started', permanent: true },
      { source: '/rest-api', destination: '/api-reference', permanent: true },
      { source: '/rest-api/:path*', destination: '/api-reference', permanent: true },
      { source: '/channels', destination: '/guides', permanent: true },
      { source: '/channels/:path*', destination: '/guides', permanent: true },
      { source: '/agents', destination: '/guides', permanent: true },
      { source: '/agents/:path*', destination: '/guides', permanent: true },
      { source: '/content-api', destination: '/api-reference/content-api', permanent: true },
      { source: '/content-api/:path*', destination: '/api-reference/content-api', permanent: true },
      { source: '/workflows', destination: '/api-reference/workflows', permanent: true },
      { source: '/workflows/:path*', destination: '/api-reference/workflows', permanent: true },
      { source: '/mcp-server/tools', destination: '/mcp-server/tools-catalog', permanent: true },
      { source: '/mcp-server/tools/:path*', destination: '/mcp-server/tools-catalog', permanent: true },
      { source: '/api-reference/system-status', destination: '/api-reference/status', permanent: true }
    ]
  },
  // Ensure environment variables are available
  env: {
    COMPOSIO_PROJECT_API_KEY: process.env.COMPOSIO_PROJECT_API_KEY || 'du48sq2qy07vkyhm8v9v8g',
    TEMPORAL_SERVER_URL: process.env.TEMPORAL_SERVER_URL,
    TEMPORAL_CLOUD_API_KEY: process.env.TEMPORAL_CLOUD_API_KEY
  },
  async headers() {
    console.log('[NEXT-CONFIG] Generando headers para Next.js');
    
    // Configuración para desarrollo y producción
    const baseHeaders = [
      {
        // Aplicar estos encabezados a todas las rutas
        source: '/(.*)',
        headers: [
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          }
        ],
      },
      {
        // Configuración específica para la ruta WebSocket
        source: '/api/agents/chat/websocket',
        headers: [
          { key: 'Connection', value: 'upgrade' },
          { key: 'Upgrade', value: 'websocket' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, OPTIONS' }
        ]
      }
    ];
    
    // Añadir configuración CORS de cors.config.js
    const allHeaders = [...corsConfig, ...baseHeaders];
    
    return allHeaders;
  }
})

export default withWorkflow(nextraConfig)
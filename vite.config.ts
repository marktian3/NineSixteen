import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

function debugTelemetryPlugin(): Plugin {
  return {
    name: 'ninesixteen-debug-telemetry',
    configureServer(server) {
      server.middlewares.use('/__debug/telemetry', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('Method Not Allowed')
          return
        }

        let body = ''
        req.on('data', (chunk) => {
          body += chunk.toString()
        })
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body)
            const debugDir = path.resolve(server.config.root, '.debug')
            fs.mkdirSync(debugDir, { recursive: true })

            const formatted = JSON.stringify(parsed, null, 2)
            const latestPath = path.join(debugDir, 'telemetry-latest.json')
            fs.writeFileSync(latestPath, formatted, 'utf8')

            const rawSessionId =
              typeof parsed.sessionId === 'string'
                ? parsed.sessionId.replace(/[^a-zA-Z0-9_-]/g, '')
                : ''
            if (rawSessionId) {
              fs.writeFileSync(
                path.join(debugDir, `telemetry-${rawSessionId}.json`),
                formatted,
                'utf8'
              )
            }

            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ ok: true, path: latestPath }))
          } catch (err) {
            res.statusCode = 400
            res.end(JSON.stringify({ ok: false, error: String(err) }))
          }
        })
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), debugTelemetryPlugin()],
})

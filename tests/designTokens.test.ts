import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { messages } from '../src/i18n/messages.ts'

const indexCss = readFileSync(fileURLToPath(new URL('../src/index.css', import.meta.url)), 'utf8')
const parameterCss = readFileSync(
  fileURLToPath(new URL('../src/components/ParameterControl.module.css', import.meta.url)),
  'utf8',
)

function token(name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(indexCss)
  assert.ok(match, `missing token --${name}`)
  return match[1]
}

function luminance(hex: string): number {
  const value = hex.replace('#', '')
  const channels = [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255)
  const [r, g, b] = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  )
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

test('approved C2 text tokens meet WCAG AA contrast (>= 4.5:1) on all surface backgrounds', () => {
  const foregrounds = ['text-primary', 'text-secondary', 'text-muted', 'cyan-soft', 'amber']
  const backgrounds = ['bg-base', 'bg-surface', 'bg-elevated']
  for (const foreground of foregrounds) {
    for (const background of backgrounds) {
      const ratio = contrast(token(foreground), token(background))
      assert.ok(ratio >= 4.5, `${foreground} on ${background} contrast ${ratio.toFixed(2)} < 4.5`)
    }
  }
})

test('accessibility foundations remain present: reduced motion, focus styles and ARIA hooks', () => {
  assert.match(indexCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  assert.match(indexCss, /:focus-visible/)
  assert.match(indexCss, /\.visually-hidden/)
  assert.match(parameterCss, /\.range:focus-visible/)
  assert.match(parameterCss, /\.preset:focus-visible/)

  const parameterTsx = readFileSync(
    fileURLToPath(new URL('../src/components/ParameterControl.tsx', import.meta.url)),
    'utf8',
  )
  assert.ok(parameterTsx.includes('aria-valuetext'))
  assert.ok(parameterTsx.includes('aria-pressed'))
  assert.ok(parameterTsx.includes('aria-describedby'))

  const resultsTsx = readFileSync(
    fileURLToPath(new URL('../src/components/ResultsWorkspace.tsx', import.meta.url)),
    'utf8',
  )
  assert.ok(resultsTsx.includes('aria-expanded'))
  assert.ok(resultsTsx.includes('aria-label={t.results.warnings}'))
  assert.ok(resultsTsx.includes('role="alert"'))
  assert.ok(resultsTsx.includes('scope="col"'))

  const appTsx = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf8')
  assert.ok(appTsx.includes('{t.common.skip}'))

  const chatTsx = readFileSync(
    fileURLToPath(new URL('../src/components/ChatWorkspace.tsx', import.meta.url)),
    'utf8',
  )
  assert.ok(chatTsx.includes('role="log"'))
  assert.ok(chatTsx.includes('aria-live="off"'))
  assert.ok(chatTsx.includes('role="status"'))
  assert.ok(chatTsx.includes('aria-live="polite"'))

  const advancedTsx = readFileSync(
    fileURLToPath(new URL('../src/components/AdvancedLab.tsx', import.meta.url)),
    'utf8',
  )
  assert.ok(advancedTsx.includes('t.lab.controlsLocked'))
  assert.equal(messages.en.results.warnings, 'Comparability warnings')
  assert.equal(messages.en.common.skip, 'Skip to main content')
  assert.equal(messages.en.lab.controlsLocked, 'Controls are locked while a run is streaming.')
  assert.equal(messages.ro.results.warnings, 'Avertismente privind comparabilitatea')
  assert.equal(messages.ro.common.skip, 'Sari la conținutul principal')
  assert.equal(messages.ro.lab.controlsLocked, 'Comenzile sunt blocate în timpul generării răspunsului.')
  assert.ok(advancedTsx.includes('role="status"'))
})

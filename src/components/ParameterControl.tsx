import { tokens } from '../i18n/format'
import { useLanguage } from '../i18n/useLanguage'
import type { CSSProperties } from 'react'
import type { TokenPresetOption } from '../lib/tokenPresets'
import styles from './ParameterControl.module.css'

interface ParameterControlProps {
  id: string
  label: string
  hint: string
  min: number
  max: number
  step: number
  format: (value: number) => string
  value: number
  onChange: (value: number) => void
  disabled?: boolean
 /** Optional unit announced to assistive technology (e.g. "tokens"). */
  unit?: string
 /** Optional explicit preset choices shown as accessible toggle buttons. */
  presets?: readonly TokenPresetOption[]
  onSelectPreset?: (value: number) => void
}

export function ParameterControl({
  id,
  label,
  hint,
  min,
  max,
  step,
  format,
  value,
  onChange,
  disabled = false,
  unit,
  presets,
  onSelectPreset,
}: ParameterControlProps) {
  const { t, language } = useLanguage()
  const fill = max > min ? `${((value - min) / (max - min)) * 100}%` : '0%'
  const valueText = unit === t.common.tokenUnit
    ? tokens(value, language)
    : [format(value), unit].filter(Boolean).join(' ')

  return (
    <div className={styles.control}>
      <div className={styles.head}>
        <label htmlFor={id} className={styles.label}>
          {label}
        </label>
        <output htmlFor={id} className={styles.value}>
          {format(value)}
        </output>
      </div>
      <input
        id={id}
        type="range"
        className={styles.range}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        aria-valuetext={valueText}
        style={{ '--fill': fill } as CSSProperties}
      />
      <div className={styles.scale} aria-hidden="true">
        <span>{format(min)}</span>
        <span>{format(max)}</span>
      </div>
      {presets !== undefined && presets.length > 0 && onSelectPreset !== undefined && (
        <div className={styles.presets} role="group" aria-label={t.lab.presets(label)}>
          {presets.map((preset) => (
            <button
              key={preset.value}
              type="button"
              className={`${styles.preset} ${preset.value === value ? styles.presetActive : ''}`}
              aria-pressed={preset.value === value}
              aria-label={
                preset.enabled
                  ? tokens(preset.value, language)
                  : t.lab.unavailablePreset(tokens(preset.value, language), preset.reason ?? t.common.unavailable)
              }
              title={preset.reason ?? tokens(preset.value, language)}
              disabled={disabled || !preset.enabled}
              onClick={() => onSelectPreset(preset.value)}
            >
              {preset.value}
            </button>
          ))}
        </div>
      )}
      <p id={`${id}-hint`} className={styles.hint}>
        {hint}
      </p>
    </div>
  )
}

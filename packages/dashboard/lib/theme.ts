export type ThemeId =
  | 'violet'
  | 'navy'
  | 'blue'
  | 'emerald'
  | 'rose'
  | 'amber'
  | 'cyan'
  | 'indigo'
  | 'fuchsia'
  | 'orange'
  | 'lime'
  | 'teal'
  | 'slate'

export interface ThemeOption {
  id: ThemeId
  name: string
  description: string
  swatch: string
  accent: string
  soft: string
}

export const THEME_STORAGE_KEY = 'xeno-theme-color'
export const DEFAULT_THEME_ID: ThemeId = 'navy'

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'violet',
    name: 'Royal Violet',
    description: 'Signature Xeno indigo-violet palette',
    swatch: '#7464e8',
    accent: '#9a8ff2',
    soft: '#f2f0ff',
  },
  {
    id: 'navy',
    name: 'Midnight Navy',
    description: 'Deep navy sidebar with electric cobalt accents',
    swatch: '#0b1635',
    accent: '#2563eb',
    soft: '#eff6ff',
  },
  {
    id: 'blue',
    name: 'Ocean Blue',
    description: 'Crisp cobalt and sky-blue accents',
    swatch: '#2563eb',
    accent: '#60a5fa',
    soft: '#eff6ff',
  },
  {
    id: 'emerald',
    name: 'Emerald Mint',
    description: 'Calm, fresh emerald green tones',
    swatch: '#059669',
    accent: '#34d399',
    soft: '#ecfdf5',
  },
  {
    id: 'rose',
    name: 'Crimson Rose',
    description: 'Warm, energetic berry-rose highlights',
    swatch: '#e11d48',
    accent: '#fb7185',
    soft: '#fff1f2',
  },
  {
    id: 'amber',
    name: 'Warm Amber',
    description: 'Rich golden-amber workspace accents',
    swatch: '#d97706',
    accent: '#fbbf24',
    soft: '#fffbeb',
  },
  {
    id: 'cyan',
    name: 'Teal Cyan',
    description: 'Clean, modern ocean-teal palette',
    swatch: '#0891b2',
    accent: '#22d3ee',
    soft: '#ecfeff',
  },
  {
    id: 'indigo',
    name: 'Deep Indigo',
    description: 'Bold midnight indigo workspace tones',
    swatch: '#4f46e5',
    accent: '#818cf8',
    soft: '#eef2ff',
  },
  {
    id: 'fuchsia',
    name: 'Electric Fuchsia',
    description: 'Vibrant magenta-fuchsia highlights',
    swatch: '#c026d3',
    accent: '#e879f9',
    soft: '#fdf4ff',
  },
  {
    id: 'orange',
    name: 'Sunset Orange',
    description: 'Energetic burnt-orange accents',
    swatch: '#ea580c',
    accent: '#fb923c',
    soft: '#fff7ed',
  },
  {
    id: 'lime',
    name: 'Forest Lime',
    description: 'Crisp botanical lime-green palette',
    swatch: '#65a30d',
    accent: '#a3e635',
    soft: '#f7fee7',
  },
  {
    id: 'teal',
    name: 'Jade Teal',
    description: 'Balanced seafoam and jade tones',
    swatch: '#0d9488',
    accent: '#2dd4bf',
    soft: '#f0fdfa',
  },
  {
    id: 'slate',
    name: 'Graphite Slate',
    description: 'Minimal, neutral slate monochrome',
    swatch: '#475569',
    accent: '#94a3b8',
    soft: '#f8fafc',
  },
]

const VALID_THEMES = new Set<string>(THEME_OPTIONS.map((t) => t.id))

export function isValidThemeId(value: string | null | undefined): value is ThemeId {
  return typeof value === 'string' && VALID_THEMES.has(value)
}

export function getStoredTheme(): ThemeId {
  if (typeof window === 'undefined') return DEFAULT_THEME_ID
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    return isValidThemeId(stored) ? stored : DEFAULT_THEME_ID
  } catch {
    return DEFAULT_THEME_ID
  }
}

export function applyTheme(themeId: ThemeId): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = themeId
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeId)
    } catch {
      // Ignore storage quota or privacy-mode errors
    }
  }
}

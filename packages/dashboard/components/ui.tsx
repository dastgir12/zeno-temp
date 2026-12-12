'use client'

import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, MoreHorizontal, Search, Trash2, X, type LucideIcon } from 'lucide-react'

export const PLACEHOLDER_AVATARS: Record<string, string> = {
  lilac: '/placeholders/avatar-violet.svg',
  violet: '/placeholders/avatar-violet.svg',
  peach: '/placeholders/avatar-peach.svg',
  mint: '/placeholders/avatar-mint.svg',
  sky: '/placeholders/avatar-sky.svg',
  rose: '/placeholders/avatar-rose.svg',
  gold: '/placeholders/avatar-gold.svg',
  owner: '/placeholder-user.jpg',
}

export function getInitials(value?: string | null, fallback = 'XN'): string {
  const letters = (value ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
  return letters || fallback
}

export function resolveAvatarSrc(initials: string, color = 'lilac', src?: string): string {
  if (src) return src
  if (initials === 'OC') return '/placeholder-user.jpg'
  return PLACEHOLDER_AVATARS[color] ?? '/placeholders/avatar-violet.svg'
}

export function XenoLogo({ size = 28, className = '' }: { size?: number; className?: string }) {
  const gradId = useId()
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="6" y1="6" x2="58" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--primary-light)" />
          <stop offset="100%" stopColor="var(--primary-strong)" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="18" fill={`url(#${gradId})`} />
      <path d="M20 20l24 24M44 20L20 44" stroke="#fff" strokeWidth="5.5" strokeLinecap="round" />
      <circle cx="46" cy="20" r="3.5" fill="var(--primary-ring)" />
    </svg>
  )
}

export function Button({
  children,
  variant = 'primary',
  icon: Icon,
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'outline' | 'danger'
  icon?: LucideIcon
}) {
  return (
    <button type={type} className={`dm-button dm-button--${variant} ${className}`} {...props}>
      {Icon && <Icon aria-hidden="true" data-icon="inline-start" />}
      {children}
    </button>
  )
}

export function PageHeading({
  title,
  description,
  actions,
}: {
  eyebrow?: string
  title: string
  description?: string
  actions?: ReactNode
}) {
  return (
    <div className="dm-page-heading">
      <div>
        <h1>{title}</h1>
        {description && <p className="dm-page-description">{description}</p>}
      </div>
      {actions && <div className="dm-heading-actions">{actions}</div>}
    </div>
  )
}

export function SubpageHeader({
  parentLabel,
  currentLabel,
  title,
  subtitle,
  badge,
  onBack,
  actions,
}: {
  parentLabel: string
  currentLabel: string
  title: string
  subtitle?: string
  badge?: ReactNode
  onBack: () => void
  actions?: ReactNode
}) {
  return (
    <div className="dm-subpage-header">
      <div className="dm-subpage-nav">
        <button type="button" className="dm-back-link" onClick={onBack}>
          <ArrowLeft aria-hidden="true" />
          <span>Back to {parentLabel}</span>
        </button>
        <span className="dm-subpage-crumb" aria-hidden="true">/</span>
        <span className="dm-subpage-current">{currentLabel}</span>
      </div>
      <div className="dm-subpage-title-row">
        <div>
          <div className="dm-subpage-heading-line">
            <h1>{title}</h1>
            {badge}
          </div>
          {subtitle && <p className="dm-page-description">{subtitle}</p>}
        </div>
        {actions && <div className="dm-heading-actions">{actions}</div>}
      </div>
    </div>
  )
}

export function Panel({
  title,
  description,
  action,
  children,
  className = '',
}: {
  title?: string
  description?: string
  action?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={`dm-panel ${className}`}>
      {(title || description || action) && (
        <div className="dm-panel-heading">
          <div>
            {title && <h2>{title}</h2>}
            {description && <p>{description}</p>}
          </div>
          {action && <div className="dm-panel-action">{action}</div>}
        </div>
      )}
      {children}
    </section>
  )
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: string }) {
  return <span className={`dm-badge dm-badge--${tone.toLowerCase().replaceAll(' ', '-')}`}>{children}</span>
}

export function Avatar({
  initials,
  color = 'lilac',
  size = 'regular',
  src,
  alt,
}: {
  initials: string
  color?: string
  size?: 'small' | 'regular' | 'large' | 'xl'
  src?: string
  alt?: string
}) {
  const imageSrc = resolveAvatarSrc(initials, color, src)
  return (
    <span className={`dm-avatar dm-avatar--${color} dm-avatar--${size} dm-avatar--image`} aria-hidden={alt ? undefined : 'true'}>
      <img src={imageSrc} alt={alt ?? ''} className="dm-avatar-img" />
      <span className="dm-avatar-fallback">{initials}</span>
    </span>
  )
}

export function Modal({
  open,
  onClose,
  title,
  eyebrow,
  description,
  icon: Icon,
  iconTone = 'violet',
  size = 'regular',
  children,
  footer,
}: {
  open: boolean
  onClose: () => void
  title: string
  eyebrow?: string
  description?: string
  icon?: LucideIcon
  iconTone?: 'violet' | 'dark' | 'mint' | 'danger'
  size?: 'regular' | 'wide'
  children: ReactNode
  footer?: ReactNode
}) {
  const dialogRef = useRef<HTMLElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    const previousFocus = document.activeElement as HTMLElement | null
    const container = dialogRef.current
    const getFocusables = () =>
      container?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
    const autoFocusEl = container?.querySelector<HTMLElement>('[autofocus], input, textarea, select')
    const initialFocusables = getFocusables()
    ;(autoFocusEl ?? initialFocusables?.[0])?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key === 'Tab') {
        const focusables = getFocusables()
        if (!focusables || focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previousFocus?.focus()
    }
  }, [open])

  if (!open || typeof document === 'undefined') return null

  return createPortal(
    <div
      className="dm-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={dialogRef}
        className={`dm-modal ${size === 'wide' ? 'dm-modal--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <button type="button" className="dm-modal-close" aria-label="Close modal" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
        {Icon && (
          <div className={`dm-modal-icon dm-modal-icon--${iconTone}`}>
            <Icon aria-hidden="true" />
          </div>
        )}
        {eyebrow && <p className="dm-eyebrow">{eyebrow}</p>}
        <h2>{title}</h2>
        {description && <p>{description}</p>}
        <div className="dm-modal-body">{children}</div>
        {footer && <div className="dm-modal-actions">{footer}</div>}
      </section>
    </div>,
    document.body,
  )
}

export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  eyebrow = 'CONFIRM ACTION',
  description,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  icon = Trash2,
  tone = 'danger',
  children,
}: {
  open: boolean
  onClose: () => void
  onConfirm: () => void
  title: string
  eyebrow?: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  icon?: LucideIcon
  tone?: 'danger' | 'violet' | 'dark' | 'mint'
  children?: ReactNode
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      iconTone={tone}
      eyebrow={eyebrow}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button
            variant={tone === 'danger' ? 'danger' : 'primary'}
            icon={icon}
            onClick={() => {
              onConfirm()
              onClose()
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Modal>
  )
}

export function Drawer({
  open,
  onClose,
  title,
  eyebrow,
  description,
  children,
  footer,
}: {
  open: boolean
  onClose: () => void
  title: string
  eyebrow?: string
  description?: string
  children: ReactNode
  footer?: ReactNode
}) {
  const drawerRef = useRef<HTMLElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    const previousFocus = document.activeElement as HTMLElement | null
    const container = drawerRef.current
    const getFocusables = () =>
      container?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
    const autoFocusEl = container?.querySelector<HTMLElement>('[autofocus], input, textarea, select')
    const initialFocusables = getFocusables()
    ;(autoFocusEl ?? initialFocusables?.[0])?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key === 'Tab') {
        const focusables = getFocusables()
        if (!focusables || focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previousFocus?.focus()
    }
  }, [open])

  if (!open || typeof document === 'undefined') return null

  return createPortal(
    <div
      className="dm-drawer-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <aside ref={drawerRef} className="dm-drawer" role="dialog" aria-modal="true" aria-label={title}>
        <div className="dm-drawer-head">
          <div>
            {eyebrow && <p className="dm-eyebrow">{eyebrow}</p>}
            <h2>{title}</h2>
            {description && <p>{description}</p>}
          </div>
          <button type="button" className="dm-modal-close" aria-label="Close drawer" onClick={onClose}>
            <X aria-hidden="true" />
          </button>
        </div>
        <div className="dm-drawer-body">{children}</div>
        {footer && <div className="dm-drawer-footer">{footer}</div>}
      </aside>
    </div>,
    document.body,
  )
}

export function MetricCard({
  label,
  value,
  change,
  detail,
  icon: Icon,
  tone = 'violet',
}: {
  label: string
  value: string
  change: string
  detail: string
  icon: LucideIcon
  tone?: string
}) {
  return (
    <article className="dm-metric-card">
      <div className={`dm-metric-icon dm-metric-icon--${tone}`}><Icon aria-hidden="true" /></div>
      <p className="dm-metric-label">{label}</p>
      <div className="dm-metric-value-row"><strong>{value}</strong><span className="dm-change">{change}</span></div>
      <p className="dm-metric-detail">{detail}</p>
    </article>
  )
}

export function ProgressBar({ value, label }: { value: number; label?: string }) {
  return (
    <div className="dm-progress-wrap">
      {label && <span className="dm-progress-label">{label}</span>}
      <div className="dm-progress" role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
      </div>
    </div>
  )
}

export function EmptyState({
  title,
  description,
  action,
  imageSrc = '/placeholders/media-preview.svg',
}: {
  title: string
  description: string
  action?: ReactNode
  imageSrc?: string
}) {
  return (
    <div className="dm-empty-state">
      <img src={imageSrc} alt="" className="dm-empty-illustration" />
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  )
}

export type ActionMenuItem = {
  label: string
  icon: LucideIcon
  onClick: () => void
  tone?: 'default' | 'danger'
}

export function ActionMenu({
  items,
  label = 'More actions',
  trigger,
}: {
  items: ActionMenuItem[]
  label?: string
  trigger?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const menuWidth = menuRef.current?.offsetWidth ?? 184
      const menuHeight = menuRef.current?.offsetHeight ?? items.length * 36 + 12
      const viewportW = window.innerWidth
      const viewportH = window.innerHeight

      let left = rect.right - menuWidth
      if (left < 12) left = 12
      if (left + menuWidth > viewportW - 12) left = viewportW - menuWidth - 12

      let top = rect.bottom + 6
      if (top + menuHeight > viewportH - 12 && rect.top - menuHeight - 6 > 12) {
        top = rect.top - menuHeight - 6
      }
      setCoords({ top, left })
    }

    updatePosition()
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [open, items.length])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`dm-icon-action ${open ? 'is-active' : ''}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((prev) => !prev)
        }}
      >
        {trigger ?? <MoreHorizontal aria-hidden="true" />}
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={label}
            className="dm-popover-menu"
            style={{ top: coords.top, left: coords.left }}
          >
            {items.map((item) => {
              const Icon = item.icon
              return (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  className={`dm-popover-item ${item.tone === 'danger' ? 'is-danger' : ''}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    setOpen(false)
                    item.onClick()
                  }}
                >
                  <Icon aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              )
            })}
          </div>,
          document.body,
        )}
    </>
  )
}

export function TableSearch({
  value,
  onChange,
  placeholder = 'Search...',
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
}) {
  return (
    <label className="dm-search-input">
      <span className="sr-only">{placeholder}</span>
      <Search aria-hidden="true" />
      <input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} />
    </label>
  )
}

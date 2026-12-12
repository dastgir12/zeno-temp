'use client'

import type { CSSProperties } from 'react'

export function Skeleton({
  width,
  height = 14,
  radius = 8,
  className = '',
  style,
}: {
  width?: number | string
  height?: number | string
  radius?: number | string
  className?: string
  style?: CSSProperties
}) {
  return (
    <span
      aria-hidden="true"
      className={`dm-skeleton ${className}`}
      style={{
        display: 'block',
        width: width ?? '100%',
        height,
        borderRadius: radius,
        ...style,
      }}
    />
  )
}

export type ModuleSkeletonVariant =
  | 'overview'
  | 'sender'
  | 'table'
  | 'split'
  | 'cards'
  | 'analytics'
  | 'settings'

export function ModuleSkeleton({ variant = 'table' }: { variant?: ModuleSkeletonVariant }) {
  return (
    <div className="dm-page-stack" role="status" aria-live="polite" aria-label="Loading module">
      <div className="dm-skel-header">
        <div className="dm-skel-stack">
          <Skeleton width={130} height={11} radius={4} />
          <Skeleton width={240} height={28} radius={8} />
          <Skeleton width={340} height={13} radius={6} />
        </div>
        <div className="dm-skel-actions">
          <Skeleton width={110} height={36} radius={8} />
          <Skeleton width={130} height={36} radius={8} />
        </div>
      </div>

      {(variant === 'overview' || variant === 'table' || variant === 'analytics') && (
        <div className="dm-metrics-grid">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="dm-metric-card">
              <Skeleton width={28} height={28} radius={8} style={{ marginBottom: 12 }} />
              <Skeleton width="55%" height={12} style={{ marginBottom: 8 }} />
              <Skeleton width="42%" height={24} />
            </div>
          ))}
        </div>
      )}

      {variant === 'sender' && (
        <>
          <div className="dm-panel" style={{ padding: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 18 }}>
              <Skeleton width={56} height={56} radius="50%" />
              <div className="dm-skel-stack" style={{ flex: 1 }}>
                <Skeleton width={180} height={18} />
                <Skeleton width={240} height={13} />
              </div>
              <Skeleton width={110} height={36} radius={8} />
            </div>
            <div className="dm-metrics-grid">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} height={68} radius={10} />
              ))}
            </div>
          </div>
          <div className="dm-panel">
            <Skeleton width={160} height={16} style={{ marginBottom: 14 }} />
            <Skeleton height={8} radius={99} style={{ marginBottom: 16 }} />
            <div className="dm-skel-actions">
              <Skeleton width={120} height={34} />
              <Skeleton width={135} height={34} />
            </div>
          </div>
        </>
      )}

      {(variant === 'overview' || variant === 'analytics') && (
        <div className="dm-overview-grid">
          <div className="dm-panel">
            <Skeleton width={180} height={16} style={{ marginBottom: 16 }} />
            <Skeleton height={210} radius={10} />
          </div>
          <div className="dm-panel">
            <Skeleton width={150} height={16} style={{ marginBottom: 16 }} />
            <div className="dm-skel-stack" style={{ gap: 14 }}>
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} height={44} radius={8} />
              ))}
            </div>
          </div>
        </div>
      )}

      {variant === 'table' && (
        <div className="dm-panel">
          <div className="dm-skel-table">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="dm-skel-table-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Skeleton width={32} height={32} radius="50%" />
                  <div className="dm-skel-stack" style={{ flex: 1 }}>
                    <Skeleton width="65%" height={13} />
                    <Skeleton width="45%" height={11} />
                  </div>
                </div>
                <Skeleton width="75%" height={13} />
                <Skeleton width={76} height={24} radius={6} />
                <Skeleton width={60} height={13} />
              </div>
            ))}
          </div>
        </div>
      )}

      {variant === 'split' && (
        <div className="dm-overview-grid">
          <div className="dm-panel">
            <Skeleton width={160} height={16} style={{ marginBottom: 14 }} />
            <div className="dm-skel-stack" style={{ gap: 12 }}>
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} height={54} radius={9} />
              ))}
            </div>
          </div>
          <div className="dm-panel">
            <Skeleton width={200} height={16} style={{ marginBottom: 14 }} />
            <Skeleton height={240} radius={10} />
          </div>
        </div>
      )}

      {variant === 'cards' && (
        <div className="dm-integration-grid">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="dm-panel">
              <Skeleton width={38} height={38} radius={10} style={{ marginBottom: 14 }} />
              <Skeleton width="60%" height={16} style={{ marginBottom: 8 }} />
              <Skeleton width="90%" height={12} style={{ marginBottom: 6 }} />
              <Skeleton width="70%" height={12} style={{ marginBottom: 16 }} />
              <Skeleton height={34} radius={8} />
            </div>
          ))}
        </div>
      )}

      {variant === 'settings' && (
        <div className="dm-settings-layout">
          <div className="dm-panel">
            <div className="dm-skel-stack" style={{ gap: 10 }}>
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} height={32} radius={7} />
              ))}
            </div>
          </div>
          <div className="dm-panel">
            <Skeleton width={180} height={18} style={{ marginBottom: 18 }} />
            <div className="dm-skel-stack" style={{ gap: 14 }}>
              <Skeleton height={38} radius={8} />
              <Skeleton height={38} radius={8} />
              <Skeleton height={38} radius={8} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

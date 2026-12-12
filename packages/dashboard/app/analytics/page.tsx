'use client'

import { AnalyticsPage } from '@/components/analytics/analytics-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <AnalyticsPage onNavigate={navigate} onToast={notify} />
}

'use client'

import { OverviewPage } from '@/components/overview/overview-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <OverviewPage onNavigate={navigate} onToast={notify} />
}

'use client'

import { DiscoveryPage } from '@/components/discover/discovery-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <DiscoveryPage onNavigate={navigate} onToast={notify} />
}

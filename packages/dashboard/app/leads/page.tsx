'use client'

import { LeadsPage } from '@/components/leads/leads-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <LeadsPage onNavigate={navigate} onToast={notify} />
}

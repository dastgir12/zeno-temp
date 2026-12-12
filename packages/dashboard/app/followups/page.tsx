'use client'

import { FollowupsPage } from '@/components/followups/followups-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <FollowupsPage onNavigate={navigate} onToast={notify} />
}

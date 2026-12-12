'use client'

import { InboxPage } from '@/components/inbox/inbox-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <InboxPage onNavigate={navigate} onToast={notify} />
}

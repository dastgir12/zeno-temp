'use client'

import { WriterPage } from '@/components/studio/writer-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <WriterPage onNavigate={navigate} onToast={notify} />
}

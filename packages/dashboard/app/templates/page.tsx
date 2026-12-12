'use client'

import { TemplatesPage } from '@/components/templates/templates-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <TemplatesPage onNavigate={navigate} onToast={notify} />
}

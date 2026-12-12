'use client'

import { IntegrationsPage } from '@/components/integrations/integrations-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { notify } = useXenoShell()
  return <IntegrationsPage onToast={notify} />
}

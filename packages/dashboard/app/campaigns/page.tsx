'use client'

import { CampaignsPage } from '@/components/campaigns/campaigns-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify } = useXenoShell()
  return <CampaignsPage onNavigate={navigate} onToast={notify} />
}

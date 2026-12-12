'use client'

import { useParams, useRouter } from 'next/navigation'
import { CampaignsPage } from '@/components/campaigns/campaigns-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const { navigate, notify } = useXenoShell()
  return (
    <CampaignsPage
      onNavigate={navigate}
      onToast={notify}
      initialCampaignId={params.id}
      onClearInitialCampaign={() => router.replace('/campaigns')}
    />
  )
}

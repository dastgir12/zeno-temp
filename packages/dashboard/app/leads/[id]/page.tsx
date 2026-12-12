'use client'

import { useParams, useRouter } from 'next/navigation'
import { LeadsPage } from '@/components/leads/leads-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const { navigate, notify } = useXenoShell()
  return (
    <LeadsPage
      onNavigate={navigate}
      onToast={notify}
      initialLeadId={params.id}
      onClearInitialLead={() => router.replace('/leads')}
    />
  )
}

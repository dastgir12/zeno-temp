'use client'

import { useParams, useRouter } from 'next/navigation'
import { TemplatesPage } from '@/components/templates/templates-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const { navigate, notify } = useXenoShell()
  return (
    <TemplatesPage
      onNavigate={navigate}
      onToast={notify}
      initialTemplateId={params.id}
      onClearInitialTemplate={() => router.replace('/templates')}
    />
  )
}

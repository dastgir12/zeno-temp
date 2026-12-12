'use client'

import { SenderProfilePage } from '@/components/sender/sender-profile-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { navigate, notify, openAuthModal } = useXenoShell()
  return <SenderProfilePage onNavigate={navigate} onToast={notify} onOpenApiKeyModal={openAuthModal} />
}

'use client'

import { SettingsPage } from '@/components/settings/settings-page'
import { useXenoShell } from '@/components/shell/xeno-shell'

export default function Page() {
  const { notify, profilePhoto, setProfilePhoto } = useXenoShell()
  return (
    <SettingsPage
      onToast={notify}
      profilePhoto={profilePhoto}
      onChangeProfilePhoto={setProfilePhoto}
    />
  )
}

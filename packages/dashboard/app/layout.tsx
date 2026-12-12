import { Analytics } from '@vercel/analytics/next'
import type { Metadata, Viewport } from 'next'
import { Poppins } from 'next/font/google'
import { Providers } from '@/components/providers'
import { XenoShell } from '@/components/shell/xeno-shell'
import { DEFAULT_THEME_ID, THEME_STORAGE_KEY } from '@/lib/theme'
import './globals.css'

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-poppins',
  display: 'swap',
})

export const metadata: Metadata = {
  title: 'Xeno — Thoughtful outreach, at scale',
  description: 'Discover leads, craft personalized X outreach, and manage every conversation from one calm Xeno workspace.',
  icons: {
    icon: [
      {
        url: '/placeholders/xeno-logo.svg',
        type: 'image/svg+xml',
      },
    ],
    apple: '/apple-icon.png',
  },
}

export const viewport: Viewport = {
  colorScheme: 'light',
  themeColor: '#f7f8fb',
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" className={poppins.variable} data-theme={DEFAULT_THEME_ID} suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});document.documentElement.dataset.theme=t||${JSON.stringify(DEFAULT_THEME_ID)};}catch(e){}})();`,
          }}
        />
      </head>
      <body className={`${poppins.className} antialiased`}>
        <Providers>
          <XenoShell>{children}</XenoShell>
        </Providers>
        {process.env.NODE_ENV === 'production' && <Analytics />}
      </body>
    </html>
  )
}

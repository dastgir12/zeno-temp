import { NextResponse, type NextRequest } from 'next/server'

const AUTH_COOKIE_NAME = 'xeno_auth'
const PUBLIC_AUTH_ROUTES = new Set(['/signin', '/signup'])

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl
  const isAuthenticated = request.cookies.get(AUTH_COOKIE_NAME)?.value === '1'
  const isPublicAuthRoute = PUBLIC_AUTH_ROUTES.has(pathname)

  if (!isAuthenticated && !isPublicAuthRoute) {
    const signInUrl = new URL('/signin', request.url)
    return NextResponse.redirect(signInUrl)
  }

  if (isAuthenticated && isPublicAuthRoute) {
    return NextResponse.redirect(new URL('/', request.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|v1|health|placeholders|.*\\..*).*)'],
}

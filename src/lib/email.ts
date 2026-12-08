import { Resend } from 'resend'
import { VerificationEmail } from '@/emails/VerificationEmail'
import { InvitationEmail } from '@/emails/InvitationEmail'
import { CompanyEmailVerificationEmail } from '@/emails/CompanyEmailVerificationEmail'
import { PasswordResetEmail } from '@/emails/PasswordResetEmail'
import fs from 'fs'
import path from 'path'
// Initialize Resend. 
// If no API key is provided (e.g. in local dev), it won't crash but sending will fail.
const resend = new Resend(process.env.RESEND_API_KEY || 're_placeholder')

// Standard sender address once the domain is verified.
const DEFAULT_SENDER = 'TheOmniStack Team <noreply@theomnistack.de>'

export async function sendVerificationEmail(toEmail: string, token: string) {
  try {
    // Generate the full verify link based on the current environment
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
    const verifyLink = `${baseUrl}/register/verify?token=${token}`

    const agbPath = path.join(process.cwd(), 'public', 'legal', 'AGB.pdf')
    const widerrufPath = path.join(process.cwd(), 'public', 'legal', 'Widerrufsbelehrung.pdf')

    const attachments = []
    
    if (fs.existsSync(agbPath)) {
      attachments.push({
        filename: 'AGB_TheOmniStack.pdf',
        content: fs.readFileSync(agbPath)
      })
    }
    
    if (fs.existsSync(widerrufPath)) {
      attachments.push({
        filename: 'Widerrufsbelehrung_TheOmniStack.pdf',
        content: fs.readFileSync(widerrufPath)
      })
    }

    const { data, error } = await resend.emails.send({
      from: DEFAULT_SENDER,
      to: [toEmail],
      subject: 'Willkommen bei TheOmniStack – Bitte E-Mail bestätigen',
      react: VerificationEmail({ verifyLink }),
      attachments: attachments.length > 0 ? attachments : undefined,
    })

    if (error) {
      console.error('[Email Service] Error sending verification email:', error)
      return { success: false, error }
    }

    return { success: true, data }
  } catch (error) {
    console.error('[Email Service] Fatal error sending verification email:', error)
    return { success: false, error }
  }
}

export async function sendInvitationEmail(toEmail: string, inviterName: string, companyName: string, token: string) {
  try {
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
    const inviteLink = `${baseUrl}/invite?token=${token}`

    const { data, error } = await resend.emails.send({
      from: DEFAULT_SENDER,
      to: [toEmail],
      subject: `Du wurdest in das Team "${companyName}" eingeladen`,
      react: InvitationEmail({ inviterName, companyName, inviteLink }),
    })

    if (error) {
      console.error('[Email Service] Error sending invitation email:', error)
      return { success: false, error }
    }

    return { success: true, data }
  } catch (error) {
    console.error('[Email Service] Fatal error sending invitation email:', error)
    return { success: false, error }
  }
}

export async function sendPasswordResetEmail(toEmail: string, token: string) {
  try {
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
    const resetLink = `${baseUrl}/reset-password?token=${token}`

    const { data, error } = await resend.emails.send({
      from: DEFAULT_SENDER,
      to: [toEmail],
      subject: 'Passwort zurücksetzen – TheOmniStack',
      react: PasswordResetEmail({ resetLink }),
    })

    if (error) {
      console.error('[Email Service] Error sending password reset email:', error)
      return { success: false, error }
    }

    return { success: true, data }
  } catch (error) {
    console.error('[Email Service] Fatal error sending password reset email:', error)
    return { success: false, error }
  }
}

export async function sendInvoiceEmail({
  toEmail,
  ccEmail,
  bccEmail,
  replyTo,
  subject,
  html,
  pdfBuffer,
  pdfFilename,
  smtpConfig
}: {
  toEmail: string
  ccEmail?: string
  bccEmail?: string
  replyTo: string
  subject: string
  html: string
  pdfBuffer?: Buffer
  pdfFilename?: string
  smtpConfig?: {
    host?: string
    port?: number
    username?: string
    password?: string
    encryption?: 'ssl' | 'tls' | 'none'
    fromEmail?: string
    fromName?: string
  }
}) {
  try {
    const parseEmails = (emails: string | undefined) => 
      emails ? emails.split(/[,;]/).map(e => e.trim()).filter(Boolean) : undefined;

    const toEmailsArray = parseEmails(toEmail) || [];
    const ccEmailsArray = parseEmails(ccEmail);
    const bccEmailsArray = parseEmails(bccEmail);
    const formattedHtml = /<(?:div|p|br|table|html)\b/i.test(html)
      ? html
      : html.replace(/\n/g, '<br />');

    if (smtpConfig && smtpConfig.host && smtpConfig.fromEmail) {
      const nodemailer = await import('nodemailer')
      const secure = smtpConfig.encryption === 'ssl' || smtpConfig.port === 465

      const transporter = nodemailer.createTransport({
        host: smtpConfig.host,
        port: smtpConfig.port || 587,
        secure,
        auth: smtpConfig.username && smtpConfig.password ? {
          user: smtpConfig.username,
          pass: smtpConfig.password,
        } : undefined,
        tls: {
          rejectUnauthorized: false
        }
      })

      const attachments = pdfBuffer && pdfFilename ? [
        {
          filename: pdfFilename,
          content: pdfBuffer,
        }
      ] : undefined

      const from = smtpConfig.fromName 
        ? `"${smtpConfig.fromName}" <${smtpConfig.fromEmail}>` 
        : smtpConfig.fromEmail

      const info = await transporter.sendMail({
        from,
        to: toEmailsArray,
        cc: ccEmailsArray,
        bcc: bccEmailsArray,
        replyTo: replyTo || undefined,
        subject: subject,
        html: formattedHtml,
        attachments,
      })

      return { success: true, data: info }
    } else {
      const attachments = pdfBuffer && pdfFilename ? [
        {
          filename: pdfFilename,
          content: pdfBuffer.toString('base64'),
        }
      ] : undefined

      const { data, error } = await resend.emails.send({
        from: DEFAULT_SENDER,
        to: toEmailsArray,
        cc: ccEmailsArray,
        bcc: bccEmailsArray,
        replyTo: replyTo,
        subject: subject,
        html: formattedHtml,
        attachments,
      })

      if (error) {
        console.error('[Email Service] Error sending invoice email:', error)
        return { success: false, error }
      }

      return { success: true, data }
    }
  } catch (error) {
    console.error('[Email Service] Fatal error sending invoice email:', error)
    return { success: false, error }
  }
}

export async function sendCompanyEmailVerificationEmail(toEmail: string, companyName: string, token: string) {
  try {
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
    const verifyLink = `${baseUrl}/settings/verify-email?token=${token}`

    const { data, error } = await resend.emails.send({
      from: DEFAULT_SENDER,
      to: [toEmail],
      subject: `Bestätige die neue E-Mail-Adresse für ${companyName}`,
      react: CompanyEmailVerificationEmail({ companyName, verifyLink }),
    })

    if (error) {
      console.error('[Email Service] Error sending company verification email:', error)
      return { success: false, error }
    }

    return { success: true, data }
  } catch (error) {
    console.error('[Email Service] Fatal error sending company verification email:', error)
    return { success: false, error }
  }
}
import { SyncNotificationEmail } from '@/emails/SyncNotificationEmail'

export async function sendSyncNotificationEmail({
  toEmail,
  companyName,
  results,
}: {
  toEmail: string
  companyName: string
  results: Array<{ marketplace: string; success: boolean; count?: number; newCount?: number; laterCount?: number; error?: string }>
}) {
  try {
    const { data, error } = await resend.emails.send({
      from: DEFAULT_SENDER,
      to: [toEmail],
      subject: `TheOmniStack - Automatischer Bestellabruf (${new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })})`,
      react: SyncNotificationEmail({ companyName, results, date: new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) }),
    })

    if (error) {
      console.error('[Email Service] Error sending sync notification email:', error)
      return { success: false, error }
    }

    return { success: true, data }
  } catch (error) {
    console.error('[Email Service] Fatal error sending sync notification email:', error)
    return { success: false, error }
  }
}

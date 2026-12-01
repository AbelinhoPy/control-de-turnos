// src/app/api/staff/route.ts
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { dbService } from '@/lib/db-service';
import type { UserData } from '@/lib/data-store';
import { sendInvitationEmail } from '@/lib/email/email-service';

function publicStaffUser(user: UserData | null) {
  if (!user) return null;
  const { passwordHash, ...profile } = user;
  return profile;
}

export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session || session.role !== 'ADMIN') {
      return NextResponse.json({ error: 'No autorizado. Solo administradores pueden consultar personal.' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const includeDeactivated = searchParams.get('includeDeactivated') === 'true';

    const staff = await dbService.listUsers(session.organizationId, includeDeactivated);
    const crews = await dbService.listCrews(session.organizationId);
    return NextResponse.json({ staff: staff.map(publicStaffUser), crews });
  } catch (error: any) {
    if (error?.code === 'DB_NOT_CONFIGURED') {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    return NextResponse.json({ error: 'Error al listar personal.' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session || session.role !== 'ADMIN') {
      return NextResponse.json({ error: 'Solo administradores pueden gestionar personal.' }, { status: 403 });
    }

    const body = await request.json();
    const { action, userId, name, crewId, baseDailyWage, phone, documentNumber, invitationId, token: inputToken } = body;

    // 1. Invitar nuevo funcionario
    if (action === 'INVITE') {
      const parsed = z.object({
        name: z.string().trim().min(1).max(120),
        email: z.string().trim().max(254).pipe(z.union([z.string().email(), z.literal('')])).optional(),
        crewId: z.string().min(1).nullish(),
      }).safeParse(body);
      if (!parsed.success) {
        return NextResponse.json({ error: 'Revisa el nombre, el correo y la cuadrilla.' }, { status: 400 });
      }
      if (parsed.data.crewId && !(await dbService.listCrews(session.organizationId)).some((crew) => crew.id === parsed.data.crewId)) {
        return NextResponse.json({ error: 'La cuadrilla seleccionada no existe.' }, { status: 400 });
      }
      const manualDelivery = !parsed.data.email;
      const slug = parsed.data.name.normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '.').slice(0, 40).replace(/^.|.$/g, '') || 'funcionario';
      const loginEmail = parsed.data.email?.toLowerCase() || slug + '.' + randomBytes(8).toString('hex') + '@turnos.invalid';

      const existing = await dbService.getUserByEmail(loginEmail);
      if (existing) {
        return NextResponse.json({ error: 'Ya existe un usuario con este correo electrónico.' }, { status: 400 });
      }

      const invitation = await dbService.createInvitation({
        organizationId: session.organizationId,
        email: loginEmail,
        name: parsed.data.name,
        role: 'FUNCIONARIO',
        crewId: parsed.data.crewId || null,
        invitedByUserId: session.userId,
      });

      const appUrl = process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;
      const inviteUrl = `${appUrl}/invitacion?token=${invitation.token}`;

      if (manualDelivery) {
        return NextResponse.json({ success: true, manualDelivery: true, loginEmail, inviteUrl });
      }

      // Enviar correo de invitación comprobando el resultado real
      const emailResult = await sendInvitationEmail(loginEmail, inviteUrl, parsed.data.name, session.name);

      const message = emailResult.success
        ? 'Invitación generada y enviada exitosamente al correo del funcionario.'
        : 'Invitación creada, pero el proveedor no pudo entregar el correo automático. Puede compartir el enlace manualmente o reintentar el envío.';

      return NextResponse.json({
        success: true,
        loginEmail,
        emailSent: emailResult.success,
        emailError: !emailResult.success
          ? emailResult.error || (emailResult.reason === 'PROVIDER_NOT_CONFIGURED' ? 'Proveedor de correo no configurado (falta RESEND_API_KEY).' : 'Error del proveedor de correo.')
          : undefined,
        message,
        invitation,
        inviteUrl, // Se provee al admin en la UI como respaldo
      });
    }

    // 1.1 Reintentar envío de correo de invitación
    if (action === 'RESEND_INVITATION') {
      let invitation = null;
      if (inputToken) {
        invitation = await dbService.getInvitationByToken(inputToken);
      } else if (invitationId) {
        invitation = await dbService.getInvitationById(invitationId);
      }

      if (!invitation || invitation.organizationId !== session.organizationId || invitation.email.endsWith('@turnos.invalid') || invitation.acceptedAt || new Date() > invitation.expiresAt) {
        return NextResponse.json({ error: 'La invitación no existe, ya fue aceptada o ha expirado.' }, { status: 400 });
      }

      const appUrl = process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;
      const inviteUrl = `${appUrl}/invitacion?token=${invitation.token}`;
      const emailResult = await sendInvitationEmail(invitation.email, inviteUrl, invitation.name, session.name);

      if (!emailResult.success) {
        return NextResponse.json({
          success: false,
          error: emailResult.error || 'No se pudo entregar el correo electrónico mediante el proveedor.',
          inviteUrl,
        }, { status: 502 });
      }

      return NextResponse.json({
        success: true,
        message: 'Correo de invitación reenviado exitosamente.',
        inviteUrl,
      });
    }

    if (['UPDATE', 'DEACTIVATE', 'REACTIVATE'].includes(action)) {
      const user = typeof userId === 'string' ? await dbService.getUser(userId) : null;
      if (!user || user.organizationId !== session.organizationId || user.role !== 'FUNCIONARIO') {
        return NextResponse.json({ error: 'Funcionario no encontrado.' }, { status: 404 });
      }
    }

    // 2. Modificar funcionario
    if (action === 'UPDATE') {
      if (!userId) {
        return NextResponse.json({ error: 'ID de usuario requerido' }, { status: 400 });
      }

      const updated = await dbService.updateUser(userId, {
        name,
        crewId,
        baseDailyWage: baseDailyWage !== undefined ? Number(baseDailyWage) : undefined,
        phone,
        documentNumber,
      });

      return NextResponse.json({ success: true, user: publicStaffUser(updated) });
    }

    // 3. Desactivar funcionario (Baja inmediata)
    if (action === 'DEACTIVATE') {
      if (!userId) {
        return NextResponse.json({ error: 'ID de usuario requerido' }, { status: 400 });
      }

      await dbService.deactivateUser(userId, session.userId);
      const user = await dbService.getUser(userId);

      return NextResponse.json({
        success: true,
        message: `${user?.name || 'El funcionario'} ha sido dado de baja. Su sesión activa ha sido revocada inmediatamente y su historial se conserva íntegro.`,
        user: publicStaffUser(user),
      });
    }

    // 4. Reactivar funcionario
    if (action === 'REACTIVATE') {
      if (!userId) {
        return NextResponse.json({ error: 'ID de usuario requerido' }, { status: 400 });
      }

      const updated = await dbService.updateUser(userId, { isActive: true });
      return NextResponse.json({
        success: true,
        message: `${updated?.name || 'El funcionario'} ha sido reactivado exitosamente.`,
        user: publicStaffUser(updated),
      });
    }

    return NextResponse.json({ error: 'Acción no reconocida' }, { status: 400 });
  } catch (error: any) {
    if (error?.code === 'DB_NOT_CONFIGURED') {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    console.error('Error en gestión de personal:', error);
    return NextResponse.json({ error: 'Error procesando la solicitud de personal.' }, { status: 500 });
  }
}

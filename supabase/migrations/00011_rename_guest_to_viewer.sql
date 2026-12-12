ALTER TABLE public.room_members
  DROP CONSTRAINT IF EXISTS room_members_role_check;

UPDATE public.room_members
SET role = 'viewer'
WHERE role = 'guest';

ALTER TABLE public.room_members
  ADD CONSTRAINT room_members_role_check
  CHECK (role IN ('owner', 'moderator', 'viewer'));

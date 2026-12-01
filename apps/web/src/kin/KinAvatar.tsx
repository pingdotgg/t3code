import { Blobatar } from "@blobatar/react";
import {
  kinInitials,
  kinInitialsFontSize,
  kinInitialsTone,
} from "@t3tools/client-runtime/kin/kinFaces";
import type { KinAvatarView } from "@t3tools/client-runtime/kin/kinScreenState";

import { KinAgentFace, KinFittedBlobatar, type KinFace } from "./KinAgentFace";
import { useKinPersonFace } from "./kinPictures";

// `header` is `md` beside a chat's title, matching its icon buttons; a pebble there fills its box.
const PIXELS = { lg: 72, header: 32, md: 32, sm: 24, xs: 16 } as const;

/**
 * Who a chat is with. A person is the picture they chose, else their initials; an agent or a
 * group is the blobatar for its stable id. With `face`, an agent's face shows what it is doing.
 */
export function KinAvatar(props: {
  readonly avatar: KinAvatarView;
  /** `header` sits beside a chat's title; `xs` leads an author line; `lg` heads a profile. */
  readonly size?: keyof typeof PIXELS;
  /** An agent's state on an open chat; without it the face is still, as in every list. */
  readonly face?: KinFace | undefined;
}) {
  const size = PIXELS[props.size ?? "md"];
  const { avatar } = props;
  return (
    <span aria-hidden data-kin-avatar={avatar.kind} className="flex shrink-0">
      {avatar.kind === "person" ? (
        <KinPersonAvatar avatar={avatar} size={size} />
      ) : avatar.kind === "agent" && props.face !== undefined ? (
        <KinAgentFace seed={avatar.seed} size={size} face={props.face} />
      ) : props.size === "header" ? (
        <KinFittedBlobatar seed={avatar.seed} size={size} />
      ) : (
        <Blobatar name={avatar.seed} size={size} alt="" draggable={false} />
      )}
    </span>
  );
}

function KinPersonAvatar(props: { readonly avatar: KinAvatarView; readonly size: number }) {
  const { size } = props;
  const face = useKinPersonFace(props.avatar.seed);
  // Until the org's profiles load, a person with no name on the row is their colour alone.
  const name = face?.name ?? props.avatar.name;
  if (face?.picture != null)
    return (
      <img
        src={face.picture}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className="rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    );
  return <KinInitials seed={props.avatar.seed} name={name} size={size} />;
}

/** Two letters on the person's colour; with no name yet, the colour alone. */
export function KinInitials(props: {
  readonly seed: string;
  readonly name: string | undefined;
  readonly size: number;
}) {
  const { size } = props;
  const letters = props.name === undefined ? null : kinInitials(props.name);
  return (
    <span
      data-kin-initials=""
      className="flex select-none items-center justify-center rounded-full font-semibold text-white leading-none tracking-tight"
      style={{
        width: size,
        height: size,
        fontSize: kinInitialsFontSize(letters ?? "", size),
        backgroundColor: kinInitialsTone(props.seed),
      }}
    >
      {letters}
    </span>
  );
}

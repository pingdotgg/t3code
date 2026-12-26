import Matter from "matter-js";

const { Bodies, Body, Composite, Constraint, Engine, Events, Query } = Matter;

const STEP = 1000 / 120;
const LOGO = 0b0010;
const THING = 0b0100;
const EDGE = 0b1000;
/** The headline the logos land on. A logo still inside something above it must not sink into it. */
const LANDING = 0b10000;
const SOLID = LOGO | THING | EDGE | LANDING;
/** A logo that starts inside something falls through it instead of being shot out. */
const GHOST = LOGO | EDGE;
/** A held logo passes in front of the page. Solid things would push back against the pointer. */
const HELD = LOGO;

type Logo = {
  el: HTMLElement;
  body: Matter.Body;
  size: number;
  home: { x: number; y: number; angle: number };
  touching: boolean;
  /** Which way it slides out of something it fell into. */
  slide: -1 | 0 | 1;
};

/** Something on a nail. It is still until a logo hits it, and it cannot swing past `limit`. */
type Hung = {
  el: HTMLElement;
  body: Matter.Body;
  x: number;
  y: number;
  rest: number;
  reach: number;
  half: number;
  limit: number;
  weight: number;
  lean: number;
  speed: number;
};

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));
const radians = (degrees: number) => (degrees * Math.PI) / 180;
const readAngle = (value: string) => radians(Number.parseFloat(value) || 0);

/** One box per letter, so logos land on the letters and drop into the gaps between them. */
function letterBoxes(heading: HTMLElement) {
  const style = getComputedStyle(heading);
  const size = Number.parseFloat(style.fontSize);
  // Measured from the font in use, because Apple devices show San Francisco and others show Inter.
  const context = document.createElement("canvas").getContext("2d")!;
  context.font = `${style.fontWeight} ${size}px ${style.fontFamily}`;
  const line = context.measureText("x");
  const content = line.fontBoundingBoxAscent + line.fontBoundingBoxDescent;
  const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const boxes: DOMRect[] = [];
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent ?? "";
    for (let index = 0; index < text.length; index++) {
      const letter = text[index] ?? "";
      if (!letter.trim()) continue;
      range.setStart(walker.currentNode, index);
      range.setEnd(walker.currentNode, index + 1);
      const rect = range.getBoundingClientRect();
      if (!rect.width) continue;
      const ink = context.measureText(letter);
      const baseline = rect.top + (rect.height - content) / 2 + line.fontBoundingBoxAscent;
      const top = baseline - ink.actualBoundingBoxAscent;
      const height = ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent;
      boxes.push(new DOMRect(rect.left, top, rect.width, height));
    }
  }
  return boxes;
}

/**
 * Logos float in the hero, drop on the first scroll, and come to rest in "Bring your own sub" on
 * things you can see. Nothing else moves unless a logo hits it.
 */
export function startLogoPhysics() {
  const hero = document.querySelector<HTMLElement>(".hero");
  const landing = document.querySelector<HTMLElement>(".byo + section h2");
  const originals = [...document.querySelectorAll<HTMLElement>(".hero-float-mark")];
  if (!hero || !landing || originals.length === 0) return;

  const engine = Engine.create({ gravity: { x: 0, y: 2.1 }, positionIterations: 8 });
  const layer = document.createElement("div");
  layer.className = "logo-layer";
  layer.ariaHidden = "true";

  let logos: Logo[] = [];
  let hung: Hung[] = [];
  let things: Matter.Body[] = [];
  let ledges: Matter.Body[] = [];
  let floor: Matter.Body;
  let floorTop = 0;
  /** The landing heading: logos drift over it while they fall, so none lands beside it. */
  let shelf = { left: 0, right: 0, bottom: 0 };
  let heroBottom = 0;
  /** Until here the bottom of the screen carries the logos. Below it they fall all the way. */
  let carryEnd = 0;
  let width = 0;
  let frame = 0;
  let lastTime = 0;
  let calmSince = 0;
  let wokenAt = 0;
  let snapshot: Array<{ x: number; y: number; angle: number }> = [];
  let grip: Matter.Constraint | null = null;
  let builtFor = "";
  const isAtTop = () => scrollY < 24;
  let wasFloating = isAtTop();

  // Copies do the falling. The originals stay in the hero, unseen, to mark where the logos start.
  const logoElements = originals.map((el) => el.cloneNode(true) as HTMLElement);
  let homes: Array<{ left: number; top: number; size: number; angle: number }> = [];
  for (const el of originals) el.style.visibility = "hidden";

  function measureHomes() {
    homes = originals.map((el) => {
      const { left, top, width: size } = el.getBoundingClientRect();
      const angle = readAngle(getComputedStyle(el).getPropertyValue("--rot"));
      return { left, top: top + scrollY, size, angle };
    });
    for (const [index, el] of logoElements.entries()) {
      el.style.width = el.style.height = `${homes[index]!.size}px`;
    }
  }

  /** Walls and floor do not stop a held logo, so the point it follows must stay between them. */
  const onPage = (x: number, y: number) => ({
    x: Math.max(0, Math.min(x, width)),
    y: Math.min(y, floorTop),
  });

  const pageSize = () => `${document.body.offsetWidth}x${document.body.offsetHeight}`;

  function build() {
    Composite.clear(engine.world, false);
    measureHomes();
    for (const { el } of hung) el.style.translate = el.style.rotate = "";
    width = document.documentElement.clientWidth;
    heroBottom = hero!.getBoundingClientRect().bottom + scrollY;

    // A section that holds still while the reader scrolls is measured where it starts.
    const held = landing!.closest<HTMLElement>("[data-holds]");
    if (held) held.style.position = "static";
    const landingLetters = letterBoxes(landing!);
    held?.style.removeProperty("position");
    const letterRange = {
      left: Math.min(...landingLetters.map((box) => box.left)),
      right: Math.max(...landingLetters.map((box) => box.right)),
    };
    // A logo that misses the letters stands next to them, on the baseline of the last line.
    const lastTop = Math.max(...landingLetters.map((box) => box.top));
    const baseline = Math.min(
      ...landingLetters.filter((box) => box.top > lastTop - 3).map((box) => box.bottom),
    );
    shelf = { ...letterRange, bottom: baseline + scrollY };
    floorTop = Math.min(floorTop || scrollY + innerHeight, shelf.bottom);

    const solid = (category: number) => (rect: DOMRect) =>
      Bodies.rectangle(
        rect.left + rect.width / 2,
        rect.top + scrollY + rect.height / 2,
        rect.width,
        rect.height,
        { isStatic: true, friction: 0.6, collisionFilter: { category, mask: LOGO } },
      );
    const letters = [...document.querySelectorAll<HTMLElement>("h1, .byo h2")].flatMap(letterBoxes);
    carryEnd = Math.max(heroBottom, ...letters.map((box) => box.bottom + scrollY));
    const blocks = [
      ...document.querySelectorAll<HTMLElement>(
        ".hero .dl-btn, .hero .award, .hero-copy p, .byo li strong, .byo li code",
      ),
    ].map((el) => el.getBoundingClientRect());
    const statics = [...letters, ...blocks].filter((rect) => rect.width > 0).map(solid(THING));
    ledges = landingLetters.filter((rect) => rect.width > 0).map(solid(LANDING));

    hung = [...document.querySelectorAll<HTMLElement>(".hero-stage > .tilt, .tile")].map((el) => {
      const rect = el.getBoundingClientRect();
      const rest = readAngle(getComputedStyle(el).rotate);
      const x = rect.left + rect.width / 2;
      const y = rect.top + scrollY + rect.height / 2;
      const small = el.matches(".tile");
      const body = Bodies.rectangle(x, y, el.offsetWidth, el.offsetHeight, {
        isStatic: true,
        friction: 0.3,
        chamfer: { radius: small ? el.offsetWidth * 0.25 : 12 },
        collisionFilter: { category: THING, mask: LOGO },
      });
      Body.setAngle(body, rest);
      return {
        el,
        body,
        x,
        y,
        rest,
        reach: el.offsetHeight / 2,
        half: el.offsetWidth / 2,
        limit: radians(small ? 3 : 1.2),
        weight: small ? 1 : 6,
        lean: 0,
        speed: 0,
      };
    });
    things = [...statics, ...hung.map(({ body }) => body)];

    const wall = (x: number) =>
      Bodies.rectangle(x, shelf.bottom / 2, 400, shelf.bottom * 4, {
        isStatic: true,
        collisionFilter: { category: EDGE, mask: LOGO },
      });
    floor = Bodies.rectangle(width / 2, 0, width * 3, 1000, {
      isStatic: true,
      friction: 0.7,
      collisionFilter: { category: EDGE, mask: LOGO },
    });
    Composite.add(engine.world, [...things, ...ledges, floor, wall(-190), wall(width + 190)]);

    // On a rebuild the logos keep their place, so a resize does not restart the fall.
    const previous = new Map(logos.map((logo) => [logo.el, logo.body]));
    logos = logoElements.map((el, index) => {
      const { left, top, size, angle } = homes[index]!;
      const home = { x: left + size / 2, y: top + size / 2, angle };
      const old = previous.get(el);
      const body = Bodies.rectangle(
        Math.min(old?.position.x ?? home.x, width - size / 2),
        old?.position.y ?? home.y,
        size,
        size,
        {
          chamfer: { radius: size * 0.25 },
          angle: old?.angle ?? angle,
          restitution: 0.3,
          friction: 0.6,
          frictionStatic: 0.8,
          frictionAir: 0.01,
          density: 0.0022,
          collisionFilter: { category: LOGO, mask: GHOST },
        },
      );
      Composite.add(engine.world, body);
      // The pointer keeps hold of a logo that is being dragged during a resize.
      if (grip && old && grip.bodyB === old) {
        grip.bodyB = body;
        grip.pointA = onPage(grip.pointA.x, grip.pointA.y);
        body.collisionFilter.mask = HELD;
      }
      return { el, body, size, home, touching: false, slide: 0 };
    });
    if (grip) Composite.add(engine.world, grip);
    builtFor = pageSize();
  }

  const findPair = <T extends { body: Matter.Body }>(list: T[], pair: Matter.Pair) =>
    list.find(({ body }) => body === pair.bodyA || body === pair.bodyB);

  Events.on(engine, "collisionStart", ({ pairs }) => {
    for (const pair of pairs) {
      const target = findPair(hung, pair);
      const logo = findPair(logos, pair);
      if (!target || !logo || logo.body.speed < 2) continue;
      const arm = clamp((logo.body.position.x - target.x) / target.half, 1);
      const force = (Math.min(logo.body.speed, 22) / 22) * (logo.size / 140) * 2.2;
      target.speed += (arm * force) / target.weight;
    }
  });

  Events.on(engine, "collisionActive", ({ pairs }) => {
    for (const pair of pairs) {
      for (const logo of logos) {
        if (logo.body === pair.bodyA || logo.body === pair.bodyB) logo.touching = true;
      }
    }
  });

  /** At the top of the page every logo floats in its place in the hero, as if on a spring. */
  function hover({ body, home }: Logo) {
    body.collisionFilter.mask = 0;
    body.force.y -= body.mass * engine.gravity.y * engine.gravity.scale;
    const turn = home.angle - body.angle;
    Body.setVelocity(body, {
      x: body.velocity.x * 0.88 + (home.x - body.position.x) * 0.012,
      y: body.velocity.y * 0.88 + (home.y - body.position.y) * 0.012,
    });
    Body.setAngularVelocity(
      body,
      body.angularVelocity * 0.88 + Math.atan2(Math.sin(turn), Math.cos(turn)) * 0.012,
    );
  }

  function release() {
    for (const { body } of logos) {
      Body.setVelocity(body, { x: (Math.random() - 0.5) * 5, y: 0 });
      Body.setAngularVelocity(body, (Math.random() - 0.5) * 0.08);
    }
  }

  function fall(logo: Logo) {
    const { body, size } = logo;
    const { x, y } = body.position;
    // One that stayed on something in the hero drops through it once the reader has moved on.
    const leftBehind = y < scrollY - size && y < heroBottom;
    const mask = body.collisionFilter.mask ?? 0;
    const inThings = Query.collides(body, things);
    const inLedges = Query.collides(body, ledges);
    // Each kind turns solid once the logo is clear of it, and stays solid from then on.
    const meets = (kind: number, inside: Matter.Collision[]) =>
      !leftBehind && (mask & kind || inside.length === 0) ? kind : 0;
    body.collisionFilter.mask = GHOST | meets(THING, inThings) | meets(LANDING, inLedges);
    const inside = [
      ...(body.collisionFilter.mask & THING ? [] : inThings),
      ...(body.collisionFilter.mask & LANDING ? [] : inLedges),
    ];

    // Came to rest inside something: slide out sideways instead of covering it.
    if (body.collisionFilter.mask === SOLID || leftBehind) logo.slide = 0;
    else if (inside.length > 0 && body.speed < 1.5) {
      const other = inside[0]!.bodyA === body ? inside[0]!.bodyB : inside[0]!.bodyA;
      logo.slide ||= x < other.position.x ? -1 : 1;
      Body.setVelocity(body, { x: logo.slide * 3, y: body.velocity.y });
    }
    const inset = size * 0.3;
    const drift = Math.max(shelf.left + inset - x, 0) + Math.min(shelf.right - inset - x, 0);
    if (drift && y > heroBottom && body.speed > 1) {
      const pull = Math.sign(drift) * Math.min(Math.abs(drift) + 80, 300);
      body.force.x += pull * body.mass * 0.0000075;
    }
    // Roll upright in the air, so most logos land the right way up.
    if (body.speed > 2) {
      const tilt = Math.atan2(Math.sin(body.angle), Math.cos(body.angle));
      Body.setAngularVelocity(body, body.angularVelocity * 0.995 - tilt * 0.0011);
    }
  }

  function swing(item: Hung) {
    const { body, x, y, rest, reach, limit } = item;
    if (!item.lean && !item.speed) return;
    const dt = STEP / 1000;
    item.speed += (-item.lean * 130 - item.speed * 15) * dt;
    item.lean += item.speed * dt;
    if (Math.abs(item.lean) > limit) {
      item.lean = clamp(item.lean, limit);
      item.speed *= -0.2;
    }
    if (Math.abs(item.lean) < 0.0004 && Math.abs(item.speed) < 0.004) item.lean = item.speed = 0;
    const angle = rest + item.lean;
    Body.setPosition(body, {
      x: x - Math.sin(item.lean) * reach,
      y: y - (1 - Math.cos(item.lean)) * reach,
    });
    Body.setAngle(body, angle);
  }

  function step(floating: boolean) {
    for (const logo of logos) {
      if (grip?.bodyB === logo.body) continue;
      if (floating) hover(logo);
      else fall(logo);
    }
    for (const logo of logos) {
      const { body, touching } = logo;
      logo.touching = false;
      // Almost at rest: take the last energy out, or a logo on two edges rocks forever.
      if (!touching || body.speed > 0.6 || grip?.bodyB === body) continue;
      Body.setVelocity(body, { x: body.velocity.x * 0.8, y: body.velocity.y * 0.8 });
      Body.setAngularVelocity(body, body.angularVelocity * 0.8);
    }
    for (const item of hung) swing(item);
    Engine.update(engine, STEP);
  }

  function render() {
    for (const { el, body, size } of logos) {
      el.style.transform = `translate3d(${body.position.x - size / 2}px, ${body.position.y - size / 2}px, 0) rotate(${body.angle}rad)`;
    }
    for (const { el, body, x, y } of hung) {
      el.style.translate = `${body.position.x - x}px ${body.position.y - y}px`;
      el.style.rotate = `${body.angle}rad`;
    }
  }

  function tick(time: number) {
    const floating = isAtTop();
    // The bottom of the screen carries the logos down with the reader. It never lifts them back up.
    const carried = scrollY + innerHeight;
    const screenEnd = carried > carryEnd ? shelf.bottom : Math.min(carried, shelf.bottom);
    floorTop = floating ? screenEnd : Math.max(floorTop, screenEnd);
    Body.setPosition(floor, { x: width / 2, y: floorTop + 500 });

    if (wasFloating && !floating) release();
    wasFloating = floating;
    const elapsed = Math.min(time - lastTime, 34);
    lastTime = time;
    for (let done = 0; done < elapsed; done += STEP) step(floating);
    render();

    // At rest means nothing went anywhere for half a second. Contacts can tremble forever.
    const swinging = hung.some(({ lean, speed }) => lean || speed);
    if (grip || swinging || hasMoved()) calmSince = time;
    const done = time - calmSince > 500 || (!grip && time - wokenAt > 7000);
    frame = done ? 0 : requestAnimationFrame(tick);
  }

  function hasMoved() {
    const moved = logos.some(({ body }, index) => {
      const last = snapshot[index];
      return (
        !last ||
        Math.hypot(body.position.x - last.x, body.position.y - last.y) > 1.5 ||
        Math.abs(body.angle - last.angle) > 0.02
      );
    });
    if (moved) snapshot = logos.map(({ body }) => ({ ...body.position, angle: body.angle }));
    return moved;
  }

  // The loop stops when everything has come to rest, so an idle page costs nothing.
  function wake() {
    calmSince = wokenAt = performance.now();
    if (frame) return;
    lastTime = calmSince;
    frame = requestAnimationFrame(tick);
  }

  function grab(event: PointerEvent, { el, body }: Logo) {
    // Touch stays free for scrolling.
    if (event.pointerType === "touch" || event.button !== 0) return;
    event.preventDefault();
    el.setPointerCapture(event.pointerId);
    const point = onPage(event.pageX, event.pageY);
    body.collisionFilter.mask = HELD;
    grip = Constraint.create({
      pointA: point,
      bodyB: body,
      pointB: { x: point.x - body.position.x, y: point.y - body.position.y },
      length: 0,
      stiffness: 0.12,
      damping: 0.08,
    });
    Composite.add(engine.world, grip);
    const move = (next: PointerEvent) => {
      if (grip) grip.pointA = onPage(next.pageX, next.pageY);
      wake();
    };
    const drop = () => {
      if (grip) Composite.remove(engine.world, grip);
      grip = null;
      el.removeEventListener("pointermove", move);
      wake();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", drop, { once: true });
    wake();
  }

  for (const [index, el] of logoElements.entries()) {
    el.addEventListener("pointerdown", (event) => grab(event, logos[index]!));
    layer.append(el);
  }
  document.body.append(layer);

  build();
  addEventListener("scroll", wake, { passive: true });
  let resize = 0;
  new ResizeObserver(() => {
    clearTimeout(resize);
    resize = window.setTimeout(() => {
      if (builtFor === pageSize()) return;
      build();
      wake();
    }, 150);
  }).observe(document.body);
  render();
  wake();
}

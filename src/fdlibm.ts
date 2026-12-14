/*!
 * `exp`, `log`, `log10` and `pow`, ported line for line from fdlibm 5.3 (`e_exp.c`, `e_log.c`, `e_log10.c`,
 * `e_pow.c` and `s_scalbn.c`), the algorithms Java's `StrictMath` is defined by, so that every implementation
 * returns the same double for the same argument (SPEC §5.4). fdlibm's word access is done through a DataView, and
 * a constant it writes by its words is built from them.
 *
 * fdlibm is Copyright (C) 1993, 2004 by Sun Microsystems, Inc. All rights reserved.
 * Developed at SunPro, a Sun Microsystems, Inc. business.
 * Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is
 * preserved.
 */

const WORDS = new DataView(new ArrayBuffer(8));

/** fdlibm's `__HI(x)`: the high 32 bits, as a signed int. */
function hi(x: number): number {
  WORDS.setFloat64(0, x);
  return WORDS.getInt32(0);
}
/** fdlibm's `__LO(x)`: the low 32 bits, unsigned. */
function lo(x: number): number {
  WORDS.setFloat64(0, x);
  return WORDS.getUint32(4);
}
/** `x` with its high word replaced — fdlibm's `__HI(x) = h`. */
function withHi(x: number, h: number): number {
  WORDS.setFloat64(0, x);
  WORDS.setInt32(0, h | 0);
  return WORDS.getFloat64(0);
}
/** The double whose words are these. */
function word(h: number, l: number): number {
  WORDS.setUint32(0, h >>> 0);
  WORDS.setUint32(4, l >>> 0);
  return WORDS.getFloat64(0);
}
/** `x` with its low word cleared — fdlibm's `__LO(x) = 0`. */
function loZero(x: number): number {
  WORDS.setFloat64(0, x);
  WORDS.setUint32(4, 0);
  return WORDS.getFloat64(0);
}

// ── e_exp.c ────────────────────────────────────────────────────────────────────────────────────

const one = 1.0;
const halF = [0.5, -0.5];
const huge = 1.0e300;
const twom1000 = word(0x01700000, 0); // 2**-1000
const o_threshold = word(0x40862e42, 0xfefa39ef); //  7.09782712893383973096e+02
const u_threshold = word(0xc0874910, 0xd52d3051); // -7.45133219101941108420e+02
const ln2HI = [word(0x3fe62e42, 0xfee00000), word(0xbfe62e42, 0xfee00000)];
const ln2LO = [word(0x3dea39ef, 0x35793c76), word(0xbdea39ef, 0x35793c76)];
const invln2 = word(0x3ff71547, 0x652b82fe);
const P1 = word(0x3fc55555, 0x5555553e);
const P2 = word(0xbf66c16c, 0x16bebd93);
const P3 = word(0x3f11566a, 0xaf25de2c);
const P4 = word(0xbebbbd41, 0xc5d26bf1);
const P5 = word(0x3e663769, 0x72bea4d0);

/** fdlibm 5.3 `__ieee754_exp`. */
export function exp(x: number): number {
  let hiPart = 0,
    loPart = 0,
    k = 0;
  let hx = hi(x);
  const xsb = (hx >>> 31) & 1; // sign bit of x
  hx &= 0x7fffffff; // high word of |x|

  // filter out non-finite argument
  if (hx >= 0x40862e42) {
    // if |x| >= 709.78...
    if (hx >= 0x7ff00000) {
      if (((hx & 0xfffff) | lo(x)) !== 0) return x + x; // NaN
      return xsb === 0 ? x : 0.0; // exp(+-inf) = {inf, 0}
    }
    if (x > o_threshold) return huge * huge; // overflow
    if (x < u_threshold) return twom1000 * twom1000; // underflow
  }

  // argument reduction
  if (hx > 0x3fd62e42) {
    // if |x| > 0.5 ln2
    if (hx < 0x3ff0a2b2) {
      // and |x| < 1.5 ln2
      hiPart = x - ln2HI[xsb]!;
      loPart = ln2LO[xsb]!;
      k = 1 - xsb - xsb;
    } else {
      k = Math.trunc(invln2 * x + halF[xsb]!); // C's (int) truncates toward zero
      const t = k;
      hiPart = x - t * ln2HI[0]!; // t*ln2HI is exact here
      loPart = t * ln2LO[0]!;
    }
    x = hiPart - loPart;
  } else if (hx < 0x3e300000) {
    // when |x| < 2**-28
    if (huge + x > one) return one + x; // trigger inexact
  } else {
    k = 0;
  }

  // x is now in primary range
  const t = x * x;
  const c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  if (k === 0) return one - ((x * c) / (c - 2.0) - x);
  const y = one - (loPart - (x * c) / (2.0 - c) - hiPart);
  if (k >= -1021) return withHi(y, hi(y) + (k << 20)); // add k to y's exponent
  return withHi(y, hi(y) + ((k + 1000) << 20)) * twom1000;
}

// ── e_log.c ────────────────────────────────────────────────────────────────────────────────────

const ln2_hi = word(0x3fe62e42, 0xfee00000);
const ln2_lo = word(0x3dea39ef, 0x35793c76);
const two54 = word(0x43500000, 0); // 1.80143985094819840000e+16
const Lg1 = word(0x3fe55555, 0x55555593);
const Lg2 = word(0x3fd99999, 0x9997fa04);
const Lg3 = word(0x3fd24924, 0x94229359);
const Lg4 = word(0x3fcc71c5, 0x1d8e78af);
const Lg5 = word(0x3fc74664, 0x96cb03de);
const Lg6 = word(0x3fc39a09, 0xd078c69f);
const Lg7 = word(0x3fc2f112, 0xdf3e5244);
const zero = 0.0;

/** fdlibm 5.3 `__ieee754_log`: the natural logarithm. */
export function log(x: number): number {
  let hx = hi(x);
  const lx = lo(x);

  let k = 0;
  if (hx < 0x00100000) {
    // x < 2**-1022
    if (((hx & 0x7fffffff) | lx) === 0) return -two54 / zero; // log(+-0) = -inf
    if (hx < 0) return (x - x) / zero; // log(-#) = NaN
    k -= 54;
    x *= two54; // subnormal number, scale up x
    hx = hi(x);
  }
  if (hx >= 0x7ff00000) return x + x;
  k += (hx >> 20) - 1023;
  hx &= 0x000fffff;
  let i = (hx + 0x95f64) & 0x100000;
  x = withHi(x, hx | (i ^ 0x3ff00000)); // normalize x or x/2
  k += i >> 20;
  const f = x - 1.0;
  if ((0x000fffff & (2 + hx)) < 3) {
    // |f| < 2**-20
    if (f === zero) {
      if (k === 0) return zero;
      const dk = k;
      return dk * ln2_hi + dk * ln2_lo;
    }
    const R = f * f * (0.5 - 0.33333333333333333 * f);
    if (k === 0) return f - R;
    const dk = k;
    return dk * ln2_hi - (R - dk * ln2_lo - f);
  }
  const s = f / (2.0 + f);
  const dk = k;
  const z = s * s;
  i = hx - 0x6147a;
  const w = z * z;
  const j = 0x6b851 - hx;
  const t1 = w * (Lg2 + w * (Lg4 + w * Lg6));
  const t2 = z * (Lg1 + w * (Lg3 + w * (Lg5 + w * Lg7)));
  i |= j;
  const R = t2 + t1;
  if (i > 0) {
    const hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + R));
    return dk * ln2_hi - (hfsq - (s * (hfsq + R) + dk * ln2_lo) - f);
  }
  if (k === 0) return f - s * (f - R);
  return dk * ln2_hi - (s * (f - R) - dk * ln2_lo - f);
}

// ── e_log10.c ──────────────────────────────────────────────────────────────────────────────────

const ivln10 = word(0x3fdbcb7b, 0x1526e50e);
const log10_2hi = word(0x3fd34413, 0x509f6000);
const log10_2lo = word(0x3d59fef3, 0x11f12b36);

/** fdlibm 5.3 `__ieee754_log10`: the logarithm in base ten. */
export function log10(x: number): number {
  let hx = hi(x);
  const lx = lo(x);

  let k = 0;
  if (hx < 0x00100000) {
    // x < 2**-1022
    if (((hx & 0x7fffffff) | lx) === 0) return -two54 / zero; // log(+-0) = -inf
    if (hx < 0) return (x - x) / zero; // log(-#) = NaN
    k -= 54;
    x *= two54; // subnormal number, scale up x
    hx = hi(x);
  }
  if (hx >= 0x7ff00000) return x + x;
  k += (hx >> 20) - 1023;
  const i = (k >>> 31) & 1; // ((unsigned)k & 0x80000000) >> 31
  hx = (hx & 0x000fffff) | ((0x3ff - i) << 20);
  const y = k + i;
  x = withHi(x, hx);
  const z = y * log10_2lo + ivln10 * log(x);
  return z + y * log10_2hi;
}

// ── s_scalbn.c ─────────────────────────────────────────────────────────────────────────────────

const twom54 = word(0x3c900000, 0); // 5.55111512312578270212e-17
const tiny = 1.0e-300;
const copysign = (x: number, y: number): number => (hi(y) < 0 ? -Math.abs(x) : Math.abs(x));

/** fdlibm 5.3 `scalbn`: x · 2^n, computed without a second rounding. */
function scalbn(x: number, n: number): number {
  let hx = hi(x);
  const lx = lo(x);
  let k = (hx & 0x7ff00000) >> 20; // extract exponent
  if (k === 0) {
    // 0 or subnormal x
    if ((lx | (hx & 0x7fffffff)) === 0) return x; // +-0
    x *= two54;
    hx = hi(x);
    k = ((hx & 0x7ff00000) >> 20) - 54;
    if (n < -50000) return tiny * x; // underflow
  }
  if (k === 0x7ff) return x + x; // NaN or Inf
  k = k + n;
  if (k > 0x7fe) return huge * copysign(huge, x); // overflow
  if (k > 0) return withHi(x, (hx & 0x800fffff) | (k << 20)); // normal result
  if (k <= -54) {
    if (n > 50000) return huge * copysign(huge, x); // in case integer overflow in n+k
    return tiny * copysign(tiny, x); // underflow
  }
  k += 54; // subnormal result
  return withHi(x, (hx & 0x800fffff) | (k << 20)) * twom54;
}

// ── e_pow.c ────────────────────────────────────────────────────────────────────────────────────

const bp = [1.0, 1.5];
const dp_h = [0.0, word(0x3fe2b803, 0x40000000)]; // 5.84962487220764160156e-01
const dp_l = [0.0, word(0x3e4cfdeb, 0x43cfd006)]; // 1.35003920212974897128e-08
const two = 2.0;
const two53 = word(0x43400000, 0); // 9007199254740992.0
// poly coefs for (3/2)*(log(x)-2s-2/3*s**3
const L1 = word(0x3fe33333, 0x33333303);
const L2 = word(0x3fdb6db6, 0xdb6fabff);
const L3 = word(0x3fd55555, 0x518f264d);
const L4 = word(0x3fd17460, 0xa91d4101);
const L5 = word(0x3fcd864a, 0x93c9db65);
const L6 = word(0x3fca7e28, 0x4a454eef);
const lg2 = word(0x3fe62e42, 0xfefa39ef);
const lg2_h = word(0x3fe62e43, 0x00000000);
const lg2_l = word(0xbe205c61, 0x0ca86c39);
const ovt = 8.0085662595372944372e-17; // -(1024-log2(ovfl+.5ulp))
const cp = word(0x3feec709, 0xdc3a03fd); // 2/(3ln2)
const cp_h = word(0x3feec709, 0xe0000000); // (float)cp
const cp_l = word(0xbe3e2fe0, 0x145b01f5); // tail of cp_h
const ivln2 = word(0x3ff71547, 0x652b82fe); // 1/ln2
const ivln2_h = word(0x3ff71547, 0x60000000); // 24b 1/ln2
const ivln2_l = word(0x3e54ae0b, 0xf85ddf44); // 1/ln2 tail

/** fdlibm 5.3 `__ieee754_pow`: x raised to the power y. */
export function pow(x: number, y: number): number {
  let z: number, ax: number, z_h: number, z_l: number, p_h: number, p_l: number;
  let y1: number, t1: number, t2: number, r: number, s: number, t: number, u: number, v: number, w: number;
  let i: number, j: number, k: number, n: number;

  const hx = hi(x);
  const lx = lo(x);
  const hy = hi(y);
  const ly = lo(y);
  let ix = hx & 0x7fffffff;
  const iy = hy & 0x7fffffff;

  // y==zero: x**0 = 1
  if ((iy | ly) === 0) return one;

  // +-NaN return x+y
  if (ix > 0x7ff00000 || (ix === 0x7ff00000 && lx !== 0) || iy > 0x7ff00000 || (iy === 0x7ff00000 && ly !== 0)) {
    return x + y;
  }

  // determine if y is an odd int when x < 0
  // yisint = 0 ... y is not an integer; 1 ... an odd int; 2 ... an even int
  let yisint = 0;
  if (hx < 0) {
    if (iy >= 0x43400000) {
      yisint = 2; // even integer y
    } else if (iy >= 0x3ff00000) {
      k = (iy >> 20) - 0x3ff; // exponent
      if (k > 20) {
        j = ly >>> (52 - k);
        if ((j << (52 - k)) >>> 0 === ly) yisint = 2 - (j & 1);
      } else if (ly === 0) {
        j = iy >> (20 - k);
        if (j << (20 - k) === iy) yisint = 2 - (j & 1);
      }
    }
  }

  // special value of y
  if (ly === 0) {
    if (iy === 0x7ff00000) {
      // y is +-inf
      if (((ix - 0x3ff00000) | lx) === 0) {
        return y - y; // inf**+-1 is NaN
      }
      if (ix >= 0x3ff00000) {
        return hy >= 0 ? y : zero; // (|x|>1)**+-inf = inf,0
      }
      return hy < 0 ? -y : zero; // (|x|<1)**-,+inf = inf,0
    }
    if (iy === 0x3ff00000) {
      // y is +-1
      return hy < 0 ? one / x : x;
    }
    if (hy === 0x40000000) return x * x; // y is 2
    if (hy === 0x3fe00000) {
      // y is 0.5
      if (hx >= 0) return Math.sqrt(x); // x >= +0 — IEEE sqrt, correctly rounded everywhere
    }
  }

  ax = Math.abs(x);
  // special value of x
  if (lx === 0) {
    if (ix === 0x7ff00000 || ix === 0 || ix === 0x3ff00000) {
      z = ax; // x is +-0,+-inf,+-1
      if (hy < 0) z = one / z; // z = (1/|x|)
      if (hx < 0) {
        if (((ix - 0x3ff00000) | yisint) === 0) {
          z = (z - z) / (z - z); // (-1)**non-int is NaN
        } else if (yisint === 1) {
          z = -z; // (x<0)**odd = -(|x|**odd)
        }
      }
      return z;
    }
  }

  n = (hx >> 31) + 1;

  // (x<0)**(non-int) is NaN
  if ((n | yisint) === 0) return (x - x) / (x - x);

  s = one; // s (sign of result -ve**odd) = -1 else = 1
  if ((n | (yisint - 1)) === 0) s = -one; // (-ve)**(odd int)

  // |y| is huge
  if (iy > 0x41e00000) {
    // if |y| > 2**31
    if (iy > 0x43f00000) {
      // if |y| > 2**64, must o/uflow
      if (ix <= 0x3fefffff) return hy < 0 ? huge * huge : tiny * tiny;
      if (ix >= 0x3ff00000) return hy > 0 ? huge * huge : tiny * tiny;
    }
    // over/underflow if x is not close to one
    if (ix < 0x3fefffff) return hy < 0 ? s * huge * huge : s * tiny * tiny;
    if (ix > 0x3ff00000) return hy > 0 ? s * huge * huge : s * tiny * tiny;
    // now |1-x| is tiny <= 2**-20, suffice to compute log(x) by x-x^2/2+x^3/3-x^4/4
    t = ax - one; // t has 20 trailing zeros
    w = t * t * (0.5 - t * (0.3333333333333333333333 - t * 0.25));
    u = ivln2_h * t; // ivln2_h has 21 sig. bits
    v = t * ivln2_l - w * ivln2;
    t1 = loZero(u + v);
    t2 = v - (t1 - u);
  } else {
    n = 0;
    // take care subnormal number
    if (ix < 0x00100000) {
      ax *= two53;
      n -= 53;
      ix = hi(ax);
    }
    n += (ix >> 20) - 0x3ff;
    j = ix & 0x000fffff;
    // determine interval
    ix = j | 0x3ff00000; // normalize ix
    if (j <= 0x3988e) {
      k = 0; // |x|<sqrt(3/2)
    } else if (j < 0xbb67a) {
      k = 1; // |x|<sqrt(3)
    } else {
      k = 0;
      n += 1;
      ix -= 0x00100000;
    }
    ax = withHi(ax, ix);

    // compute ss = s_h+s_l = (x-1)/(x+1) or (x-1.5)/(x+1.5)
    u = ax - bp[k]!; // bp[0]=1.0, bp[1]=1.5
    v = one / (ax + bp[k]!);
    const ss = u * v;
    const s_h = loZero(ss);
    // t_h=ax+bp[k] High
    let t_h = withHi(zero, ((ix >> 1) | 0x20000000) + 0x00080000 + (k << 18));
    let t_l = ax - (t_h - bp[k]!);
    const s_l = v * (u - s_h * t_h - s_h * t_l);
    // compute log(ax)
    let s2 = ss * ss;
    r = s2 * s2 * (L1 + s2 * (L2 + s2 * (L3 + s2 * (L4 + s2 * (L5 + s2 * L6)))));
    r += s_l * (s_h + ss);
    s2 = s_h * s_h;
    t_h = loZero(3.0 + s2 + r);
    t_l = r - (t_h - 3.0 - s2);
    // u+v = ss*(1+...)
    u = s_h * t_h;
    v = s_l * t_h + t_l * ss;
    // 2/(3log2)*(ss+...)
    p_h = loZero(u + v);
    p_l = v - (p_h - u);
    z_h = cp_h * p_h; // cp_h+cp_l = 2/(3*log2)
    z_l = cp_l * p_h + p_l * cp + dp_l[k]!;
    // log2(ax) = (ss+..)*2/(3*log2) = n + dp_h + z_h + z_l
    t = n;
    t1 = loZero(z_h + z_l + dp_h[k]! + t);
    t2 = z_l - (t1 - t - dp_h[k]! - z_h);
  }

  // split up y into y1+y2 and compute (y1+y2)*(t1+t2)
  y1 = loZero(y);
  p_l = (y - y1) * t1 + y * t2;
  p_h = y1 * t1;
  z = p_l + p_h;
  j = hi(z);
  i = lo(z) | 0;
  if (j >= 0x40900000) {
    // z >= 1024
    if (((j - 0x40900000) | i) !== 0) return s * huge * huge; // if z > 1024: overflow
    if (p_l + ovt > z - p_h) return s * huge * huge; // overflow
  } else if ((j & 0x7fffffff) >= 0x4090cc00) {
    // z <= -1075
    if (((j - 0xc090cc00) | i) !== 0) return s * tiny * tiny; // z < -1075: underflow
    if (p_l <= z - p_h) return s * tiny * tiny; // underflow
  }
  // compute 2**(p_h+p_l)
  i = j & 0x7fffffff;
  k = (i >> 20) - 0x3ff;
  n = 0;
  if (i > 0x3fe00000) {
    // if |z| > 0.5, set n = [z+0.5]
    n = j + (0x00100000 >> (k + 1));
    k = ((n & 0x7fffffff) >> 20) - 0x3ff; // new k for n
    t = withHi(zero, n & ~(0x000fffff >> k));
    n = ((n & 0x000fffff) | 0x00100000) >> (20 - k);
    if (j < 0) n = -n;
    p_h -= t;
  }
  t = loZero(p_l + p_h);
  u = t * lg2_h;
  v = (p_l - (t - p_h)) * lg2 + t * lg2_l;
  z = u + v;
  w = v - (z - u);
  t = z * z;
  t1 = z - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  r = (z * t1) / (t1 - two) - (w + z * w);
  z = one - (r - z);
  j = hi(z);
  j += n << 20;
  if (j >> 20 <= 0) {
    z = scalbn(z, n); // subnormal output
  } else {
    z = withHi(z, hi(z) + (n << 20));
  }
  return s * z;
}

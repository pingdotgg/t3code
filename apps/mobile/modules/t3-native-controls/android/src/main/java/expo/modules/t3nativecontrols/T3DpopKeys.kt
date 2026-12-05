package expo.modules.t3nativecontrols

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPrivateKeySpec

/** P-256 keys for DPoP proofs, as 32-byte private scalars and 65-byte uncompressed public points. */
internal object T3DpopKeys {
  private const val SCALAR_BYTES = 32
  private const val CURVE = "secp256r1"
  private const val ALGORITHM = "SHA256withECDSA"
  private const val UNCOMPRESSED: Byte = 0x04

  // NIST FIPS 186-4 P-256 (secp256r1) domain constants, where curve parameter a = -3 mod p.
  private val P256_P =
    BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
  private val P256_N =
    BigInteger("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", 16)
  private val P256_GX =
    BigInteger("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", 16)
  private val P256_GY =
    BigInteger("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", 16)
  private val THREE = BigInteger.valueOf(3)
  private val FOUR = BigInteger.valueOf(4)
  private val INFINITY = JacobianPoint(BigInteger.ZERO, BigInteger.ONE, BigInteger.ZERO)

  private data class JacobianPoint(val x: BigInteger, val y: BigInteger, val z: BigInteger)

  // Avoid generating a throwaway EC keypair on API 26+ while keeping API 24-25 fallback safe.
  private val curve: ECParameterSpec by lazy {
    runCatching {
      AlgorithmParameters.getInstance("EC").apply {
        init(ECGenParameterSpec(CURVE))
      }.getParameterSpec(ECParameterSpec::class.java)
    }.getOrElse {
      (newKeyPair().public as ECPublicKey).params
    }
  }

  private fun newKeyPair() = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec(CURVE))
    generateKeyPair()
  }

  /** The private scalar followed by the public point. */
  fun generate(): ByteArray {
    val pair = newKeyPair()
    val point = (pair.public as ECPublicKey).w
    return scalar((pair.private as ECPrivateKey).s) +
      byteArrayOf(UNCOMPRESSED) +
      scalar(point.affineX) +
      scalar(point.affineY)
  }

  /** Verifies that `publicKey` equals `d * G` on P-256 without a JCA ECDSA sign/verify round-trip. */
  fun matches(privateKey: ByteArray, publicKey: ByteArray): Boolean {
    require(privateKey.size == SCALAR_BYTES) { "A DPoP private key is 32 bytes." }
    require(publicKey.size == 1 + 2 * SCALAR_BYTES && publicKey[0] == UNCOMPRESSED) {
      "A DPoP public key is an uncompressed P-256 point."
    }
    val derived = derivePublicPoint(BigInteger(1, privateKey)) ?: return false
    val x = BigInteger(1, publicKey.copyOfRange(1, 1 + SCALAR_BYTES))
    val y = BigInteger(1, publicKey.copyOfRange(1 + SCALAR_BYTES, publicKey.size))
    return derived.first == x && derived.second == y
  }

  /** ES256 over the JWS signing input, as the raw `r‖s` pair JWS uses. */
  fun sign(privateKey: ByteArray, signingInput: ByteArray): ByteArray {
    val der = Signature.getInstance(ALGORITHM).run {
      initSign(privateKey(privateKey))
      update(signingInput)
      sign()
    }
    return rawSignature(der)
  }

  /** Converts JCA's DER `SEQUENCE { INTEGER r, INTEGER s }` to fixed-width `r‖s`. */
  internal fun rawSignature(der: ByteArray): ByteArray {
    var offset = 0
    fun expect(tag: Int) = require(der[offset++].toInt() == tag) { "Malformed ECDSA signature." }
    fun length(): Int {
      val first = der[offset++].toInt() and 0xff
      if (first < 0x80) return first
      var length = 0
      repeat(first and 0x7f) { length = (length shl 8) or (der[offset++].toInt() and 0xff) }
      return length
    }
    fun integer(): BigInteger {
      expect(0x02)
      val length = length()
      return BigInteger(1, der.copyOfRange(offset, offset + length)).also { offset += length }
    }
    expect(0x30)
    length()
    return scalar(integer()) + scalar(integer())
  }

  private fun derivePublicPoint(d: BigInteger): Pair<BigInteger, BigInteger>? {
    if (d.signum() <= 0 || d >= P256_N) return null
    var acc = INFINITY
    for (bit in d.bitLength() - 1 downTo 0) {
      acc = jacobianDouble(acc)
      if (d.testBit(bit)) acc = jacobianAddGenerator(acc)
    }
    return if (acc.z.signum() == 0) {
      null
    } else {
      val zInv = acc.z.modInverse(P256_P)
      val zInv2 = zInv.multiply(zInv).mod(P256_P)
      val x = acc.x.multiply(zInv2).mod(P256_P)
      val y = acc.y.multiply(zInv2).mod(P256_P).multiply(zInv).mod(P256_P)
      x to y
    }
  }

  private fun jacobianDouble(pt: JacobianPoint): JacobianPoint {
    if (pt.z.signum() == 0 || pt.y.signum() == 0) return INFINITY
    val z1Sq = pt.z.multiply(pt.z).mod(P256_P)
    val m = THREE.multiply(pt.x.subtract(z1Sq)).multiply(pt.x.add(z1Sq)).mod(P256_P)
    val y1Sq = pt.y.multiply(pt.y).mod(P256_P)
    val s = FOUR.multiply(pt.x).multiply(y1Sq).mod(P256_P)
    val x3 = m.multiply(m).subtract(s.shiftLeft(1)).mod(P256_P)
    val y3 = m.multiply(s.subtract(x3)).subtract(y1Sq.multiply(y1Sq).shiftLeft(3)).mod(P256_P)
    val z3 = pt.y.multiply(pt.z).shiftLeft(1).mod(P256_P)
    return JacobianPoint(x3, y3, z3)
  }

  private fun jacobianAddGenerator(pt: JacobianPoint): JacobianPoint {
    if (pt.z.signum() == 0) return JacobianPoint(P256_GX, P256_GY, BigInteger.ONE)
    val z1Sq = pt.z.multiply(pt.z).mod(P256_P)
    val u2 = P256_GX.multiply(z1Sq).mod(P256_P)
    val s2 = P256_GY.multiply(z1Sq).mod(P256_P).multiply(pt.z).mod(P256_P)
    val h = u2.subtract(pt.x).mod(P256_P)
    val r = s2.subtract(pt.y).mod(P256_P)
    return when {
      h.signum() == 0 -> if (r.signum() == 0) jacobianDouble(pt) else INFINITY
      else -> {
        val hSq = h.multiply(h).mod(P256_P)
        val hCu = hSq.multiply(h).mod(P256_P)
        val u1HSq = pt.x.multiply(hSq).mod(P256_P)
        val x3 = r.multiply(r).subtract(hCu).subtract(u1HSq.shiftLeft(1)).mod(P256_P)
        val y3 = r.multiply(u1HSq.subtract(x3)).subtract(pt.y.multiply(hCu)).mod(P256_P)
        val z3 = h.multiply(pt.z).mod(P256_P)
        JacobianPoint(x3, y3, z3)
      }
    }
  }

  private fun privateKey(bytes: ByteArray): PrivateKey {
    require(bytes.size == SCALAR_BYTES) { "A DPoP private key is 32 bytes." }
    return KeyFactory.getInstance("EC")
      .generatePrivate(ECPrivateKeySpec(BigInteger(1, bytes), curve))
  }

  /** Big-endian and left-padded to 32 bytes, without BigInteger's sign byte. */
  private fun scalar(value: BigInteger): ByteArray {
    val bytes = value.toByteArray()
    return when {
      bytes.size > SCALAR_BYTES -> bytes.copyOfRange(bytes.size - SCALAR_BYTES, bytes.size)
      else -> ByteArray(SCALAR_BYTES - bytes.size) + bytes
    }
  }
}

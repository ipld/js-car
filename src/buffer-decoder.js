import { decode as decodeDagCbor } from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import * as Digest from 'multiformats/hashes/digest'
import { createVerifier, verifySync } from './block-verifier.js'
import { CIDV0_BYTES, decodeV2Header, decodeVarint, getMultihashLength, V2_HEADER_LENGTH } from './decoder-common.js'
import { CarV1HeaderOrV2Pragma } from './header-validator.js'
import { DEFAULT_MAX_ALLOWED_HEADER_SIZE, DEFAULT_MAX_ALLOWED_SECTION_SIZE, assertHeaderSize, assertSectionSize, resolveLimits } from './limits.js'

/**
 * @typedef {import('./api.js').Block} Block
 * @typedef {import('./api.js').BlockHeader} BlockHeader
 * @typedef {import('./api.js').BlockIndex} BlockIndex
 * @typedef {import('./coding.js').BytesBufferReader} BytesBufferReader
 * @typedef {import('./coding.js').CarHeader} CarHeader
 * @typedef {import('./coding.js').CarV2Header} CarV2Header
 * @typedef {import('./coding.js').CarV2FixedHeader} CarV2FixedHeader
 * @typedef {import('./api.js').CarDecodeOptions} CarDecodeOptions
 */

/**
 * Reads header data from a `BytesReader`. The header may either be in the form
 * of a `CarHeader` or `CarV2Header` depending on the CAR being read.
 *
 * @name decoder.readHeader(reader)
 * @param {BytesBufferReader} reader
 * @param {number} [strictVersion]
 * @param {number} [maxAllowedHeaderSize]
 * @returns {CarHeader | CarV2Header}
 */
export function readHeader (reader, strictVersion, maxAllowedHeaderSize = DEFAULT_MAX_ALLOWED_HEADER_SIZE) {
  const length = decodeVarint(reader.upTo(8), reader)
  if (length === 0) {
    throw new Error('Invalid CAR header (zero length)')
  }
  assertHeaderSize(length, maxAllowedHeaderSize)
  const header = reader.exactly(length, true)
  const block = decodeDagCbor(header)
  if (CarV1HeaderOrV2Pragma.toTyped(block) === undefined) {
    throw new Error('Invalid CAR header format')
  }
  if ((block.version !== 1 && block.version !== 2) || (strictVersion !== undefined && block.version !== strictVersion)) {
    throw new Error(`Invalid CAR version: ${block.version}${strictVersion !== undefined ? ` (expected ${strictVersion})` : ''}`)
  }
  if (block.version === 1) {
    // CarV1HeaderOrV2Pragma makes roots optional, let's make it mandatory
    if (!Array.isArray(block.roots)) {
      throw new Error('Invalid CAR header format')
    }
    return block
  }
  // version 2
  if (block.roots !== undefined) {
    throw new Error('Invalid CAR header format')
  }
  const v2Header = decodeV2Header(reader.exactly(V2_HEADER_LENGTH, true))
  if (v2Header.dataOffset < reader.pos) {
    throw new Error(`Invalid CARv2 header: dataOffset (${v2Header.dataOffset}) is smaller than header size (${reader.pos})`)
  }
  reader.seek(v2Header.dataOffset - reader.pos)
  const v1Header = readHeader(reader, 1, maxAllowedHeaderSize)
  return Object.assign(v1Header, v2Header)
}

/**
 * Reads CID sync
 *
 * @param {BytesBufferReader} reader
 * @param {number} sectionLength
 * @returns {{ cid: CID, cidLength: number }}
 */
function readCid (reader, sectionLength) {
  const cidStart = reader.pos
  const first = reader.exactly(2, false)
  if (first[0] === CIDV0_BYTES.SHA2_256 && first[1] === CIDV0_BYTES.LENGTH) {
    // cidv0: 0x12 code byte + 0x20 length byte + 32-byte sha2-256 digest
    const cidLength = 34
    if (cidLength > sectionLength) {
      throw new Error(`Invalid CAR section (CID of length ${cidLength} exceeds section length ${sectionLength})`)
    }
    const bytes = reader.exactly(cidLength, true)
    return { cid: CID.create(0, CIDV0_BYTES.DAG_PB, Digest.decode(bytes)), cidLength }
  }

  const version = decodeVarint(reader.upTo(8), reader)
  if (version !== 1) {
    throw new Error(`Unexpected CID version (${version})`)
  }
  const codec = decodeVarint(reader.upTo(8), reader)
  const mhLength = getMultihashLength(reader.upTo(8))
  const cidLength = Number(reader.pos - cidStart) + mhLength
  if (cidLength > sectionLength) {
    throw new Error(`Invalid CAR section (CID of length ${cidLength} exceeds section length ${sectionLength})`)
  }
  const bytes = reader.exactly(mhLength, true)
  return { cid: CID.create(version, codec, Digest.decode(bytes)), cidLength }
}

/**
 * Reads the leading data of an individual block from CAR data from a
 * `BytesBufferReader`. Returns a `BlockHeader` object which contains
 * `{ cid, length, blockLength }` which can be used to either index the block
 * or read the block binary data.
 *
 * @name decoder.readBlockHead(reader)
 * @param {BytesBufferReader} reader
 * @param {number} [maxAllowedSectionSize]
 * @returns {BlockHeader}
 */
export function readBlockHead (reader, maxAllowedSectionSize = DEFAULT_MAX_ALLOWED_SECTION_SIZE) {
  // length includes a CID + Binary, where CID has a variable length
  // we have to deal with
  const start = reader.pos
  const sectionLength = decodeVarint(reader.upTo(8), reader)
  if (sectionLength === 0) {
    throw new Error('Invalid CAR section (zero length)')
  }
  assertSectionSize(sectionLength, maxAllowedSectionSize)
  const length = Number(reader.pos - start) + sectionLength
  const { cid, cidLength } = readCid(reader, sectionLength)
  return { cid, length, blockLength: sectionLength - cidLength }
}

/**
 * Returns Car header and blocks from a Uint8Array
 *
 * @param {Uint8Array} bytes
 * @param {CarDecodeOptions} [options]
 * @returns {{ header : CarHeader | CarV2Header , blocks: Block[]}}
 */
export function fromBytes (bytes, options) {
  const { maxAllowedHeaderSize, maxAllowedSectionSize } = resolveLimits(options)
  const verify = createVerifier(options)
  let reader = bytesReader(bytes)
  const header = readHeader(reader, undefined, maxAllowedHeaderSize)
  if (header.version === 2) {
    const v1length = reader.pos - header.dataOffset
    reader = limitReader(reader, header.dataSize - v1length)
  }

  const blocks = []
  while (reader.upTo(8).length > 0) {
    const { cid, blockLength } = readBlockHead(reader, maxAllowedSectionSize)
    const block = { cid, bytes: reader.exactly(blockLength, true) }
    if (verify) {
      verifySync(verify, block)
    }
    blocks.push(block)
  }

  return {
    header, blocks
  }
}

/**
 * Creates a `BytesBufferReader` from a `Uint8Array`.
 *
 * @name decoder.bytesReader(bytes)
 * @param {Uint8Array} bytes
 * @returns {BytesBufferReader}
 */
export function bytesReader (bytes) {
  let pos = 0

  /** @type {BytesBufferReader} */
  return {
    upTo (length) {
      return bytes.subarray(pos, pos + Math.min(length, bytes.length - pos))
    },

    exactly (length, seek = false) {
      if (length > bytes.length - pos) {
        throw new Error('Unexpected end of data')
      }

      const out = bytes.subarray(pos, pos + length)
      if (seek) {
        pos += length
      }
      return out
    },

    seek (length) {
      pos += length
    },

    get pos () {
      return pos
    }
  }
}

/**
 * Wraps a `BytesBufferReader` in a limiting `BytesBufferReader` which limits maximum read
 * to `byteLimit` bytes. It _does not_ update `pos` of the original
 * `BytesBufferReader`.
 *
 * @name decoder.limitReader(reader, byteLimit)
 * @param {BytesBufferReader} reader
 * @param {number} byteLimit
 * @returns {BytesBufferReader}
 */
export function limitReader (reader, byteLimit) {
  let bytesRead = 0

  /** @type {BytesBufferReader} */
  return {
    upTo (length) {
      let bytes = reader.upTo(length)
      if (bytes.length + bytesRead > byteLimit) {
        bytes = bytes.subarray(0, byteLimit - bytesRead)
      }
      return bytes
    },

    exactly (length, seek = false) {
      const bytes = reader.exactly(length, seek)
      if (bytes.length + bytesRead > byteLimit) {
        throw new Error('Unexpected end of data')
      }
      if (seek) {
        bytesRead += length
      }
      return bytes
    },

    seek (length) {
      bytesRead += length
      reader.seek(length)
    },

    get pos () {
      return reader.pos
    }
  }
}

/* eslint-env mocha */
import { assert } from 'chai'
import { CarBufferReader } from '../src/buffer-reader.js'
import { CarReader } from '../src/reader.js'

describe('CARv2 dataOffset validation', () => {
  it('rejects dataOffset smaller than CARv2 header size', async () => {
    // 11-byte CARv2 pragma + 40-byte fixed header with dataOffset = 0
    const pragma = Uint8Array.from([0x0a, 0xa1, 0x67, 0x76, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e, 0x02])
    const v2 = new Uint8Array(40)
    const car = new Uint8Array(pragma.length + v2.length)
    car.set(pragma, 0)
    car.set(v2, pragma.length)

    assert.throws(
      () => CarBufferReader.fromBytes(car),
      /Invalid CARv2 header: dataOffset/
    )

    try {
      await CarReader.fromBytes(car)
      assert.fail('expected CarReader.fromBytes to reject invalid dataOffset')
    } catch (/** @type {any} */ err) {
      assert.match(err.message, /Invalid CARv2 header: dataOffset/)
    }
  })
})

class BinaryHeapOpenSet {
  constructor (compare = (left, right) => left.f - right.f) {
    // Initialing the array heap and adding a dummy element at index 0
    this.heap = [null]
    this.compare = compare
  }

  size () {
    return this.heap.length - 1
  }

  isEmpty () {
    return this.heap.length === 1
  }

  peek () {
    return this.heap[1]
  }

  push (val) {
    // Inserting the new node at the end of the heap array
    this.heap.push(val)

    // Finding the correct position for the new node
    let current = this.heap.length - 1
    let parent = current >>> 1

    // Traversing up the parent node until the current node is greater than the parent
    while (current > 1 && this.compare(this.heap[parent], this.heap[current]) > 0) {
      [this.heap[parent], this.heap[current]] = [this.heap[current], this.heap[parent]]
      current = parent
      parent = current >>> 1
    }
  }

  replace (previous, val) {
    let current = this.heap.indexOf(previous)
    this.heap[current] = val
    let parent = current >>> 1

    // Traversing up the parent node until the current node is greater than the parent
    while (current > 1 && this.compare(this.heap[parent], this.heap[current]) > 0) {
      [this.heap[parent], this.heap[current]] = [this.heap[current], this.heap[parent]]
      current = parent
      parent = current >>> 1
    }
  }

  pop () {
    // Smallest element is at the index 1 in the heap array
    const smallest = this.heap[1]

    this.heap[1] = this.heap[this.heap.length - 1]
    this.heap.splice(this.heap.length - 1)

    const size = this.heap.length - 1

    if (size < 2) return smallest

    const val = this.heap[1]
    let index = 1
    let smallerChild = 2
    do {
      let smallerChildNode = this.heap[smallerChild]
      if (smallerChild < size) {
        const rightChildNode = this.heap[smallerChild + 1]
        if (this.compare(smallerChildNode, rightChildNode) > 0) {
          smallerChild++
          smallerChildNode = rightChildNode
        }
      }
      if (this.compare(val, smallerChildNode) <= 0) {
        break
      }
      this.heap[index] = smallerChildNode
      this.heap[smallerChild] = val
      index = smallerChild

      smallerChild *= 2
    } while (smallerChild <= size)

    return smallest
  }
}

module.exports = BinaryHeapOpenSet

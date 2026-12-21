package mesh

import (
	"container/heap"
	"math"
	"sort"
)

// 转发表（W2 + Phase 5B）：LSDB → Dijkstra → 到每个可达节点的「主/备下一跳」。
//
// 对齐 MobiHop route.rs：
//   - 边权 = 邻居声明的质量样本（与 PathCandidate.Score 同一公式，见 constants.go）；
//   - 每个目的地给出 primary + backup 两组下一跳（RouteDecision）；
//   - backup 用**节点不相交**求法：禁掉主路径的中间节点（含主用首跳）后再跑 Dijkstra。
//
// Phase 5B 优化：紧凑 0..N 索引 + 代数标记复用缓冲 + 二叉堆；
// 对共享同一主用首跳的多个目的缓存替代 SPT，碰撞时才逐目的重跑，结果与旧参考实现等价。

const (
	// UnknownNeighborRTTMS 是邻居尚未测到 RTT 时声明的占位值。
	UnknownNeighborRTTMS = 100
)

type RouteDecision struct {
	Primary    NodeID  // 主下一跳（本机直连对端）
	Backup     NodeID  // 备用下一跳；HasBackup=false 时为零值
	Cost       float64 // 主路径总代价（毫秒当量）
	Hops       int     // 主路径跳数（直连 = 1）
	BackupCost float64 // 备用路径总代价
	HasBackup  bool
}

type RouteTable struct {
	Self    NodeID
	Version uint64
	Routes  map[NodeID]RouteDecision
}

func (t *RouteTable) Decision(dst NodeID) (RouteDecision, bool) {
	if t == nil {
		return RouteDecision{}, false
	}
	d, ok := t.Routes[dst]
	return d, ok
}

func (t *RouteTable) NextHops(dst, from NodeID) []NodeID {
	d, ok := t.Decision(dst)
	if !ok {
		return nil
	}
	out := make([]NodeID, 0, 2)
	for _, hop := range []NodeID{d.Primary, d.Backup} {
		if hop == (NodeID{}) {
			continue
		}
		if hop == from && d.HasBackup {
			continue
		}
		dup := false
		for _, h := range out {
			if h == hop {
				dup = true
				break
			}
		}
		if !dup {
			out = append(out, hop)
		}
	}
	return out
}

func edgeCostMS(e NeighborEntry) float64 {
	rtt := float64(e.RTTMS)
	if rtt <= 0 {
		rtt = UnknownNeighborRTTMS
	}
	rttMin := rtt
	if e.RTTMinMS != nil {
		rttMin = float64(*e.RTTMinMS)
		if rttMin > rtt {
			rttMin = rtt
		}
	}
	variance := rtt - rttMin
	if variance < 0 {
		variance = 0
	}
	jitter := 0.0
	if e.JitterMS != nil {
		jitter = float64(*e.JitterMS)
	}
	return WRttMin*rttMin + WRttVar*variance + WJitter*jitter +
		e.LossRate*LossWeight + RelayPenaltyMS
}

func buildGraph(descs map[NodeID]NodeDescriptor) map[NodeID]map[NodeID]float64 {
	adj := make(map[NodeID]map[NodeID]float64, len(descs))
	for id, d := range descs {
		edges := make(map[NodeID]float64, len(d.Neighbors))
		for _, e := range d.Neighbors {
			if e.NodeID == id {
				continue
			}
			edges[e.NodeID] = edgeCostMS(e)
		}
		adj[id] = edges
	}
	return adj
}

const denseNoNode = -1

type denseEdge struct {
	to int
	w  float64
}

type denseGraph struct {
	ids []NodeID
	idx map[NodeID]int
	adj [][]denseEdge
}

func buildDenseGraph(adj map[NodeID]map[NodeID]float64, self NodeID) (*denseGraph, int) {
	set := make(map[NodeID]struct{}, len(adj)+1)
	set[self] = struct{}{}
	for u, nbrs := range adj {
		set[u] = struct{}{}
		for v := range nbrs {
			set[v] = struct{}{}
		}
	}
	ids := make([]NodeID, 0, len(set))
	for id := range set {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return lessNodeID(ids[i], ids[j]) })
	idx := make(map[NodeID]int, len(ids))
	for i, id := range ids {
		idx[id] = i
	}
	g := &denseGraph{ids: ids, idx: idx, adj: make([][]denseEdge, len(ids))}
	for u, nbrs := range adj {
		ui := idx[u]
		for v, w := range nbrs {
			vi, ok := idx[v]
			if !ok {
				continue
			}
			g.adj[ui] = append(g.adj[ui], denseEdge{to: vi, w: w})
		}
		sort.Slice(g.adj[ui], func(i, j int) bool { return g.adj[ui][i].to < g.adj[ui][j].to })
	}
	return g, idx[self]
}

type denseHeapItem struct {
	cost float64
	node int
	id   NodeID
}

type denseHeap []denseHeapItem

func (h denseHeap) Len() int { return len(h) }
func (h denseHeap) Less(i, j int) bool {
	if h[i].cost != h[j].cost {
		return h[i].cost < h[j].cost
	}
	return lessNodeID(h[i].id, h[j].id)
}
func (h denseHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *denseHeap) Push(x any)   { *h = append(*h, x.(denseHeapItem)) }
func (h *denseHeap) Pop() any {
	old := *h
	n := len(old)
	it := old[n-1]
	*h = old[:n-1]
	return it
}

type DenseDijkstra struct {
	dist      []float64
	distGen   []uint32
	prev      []int
	bannedGen []uint32
	gen       uint32
	bGen      uint32
	heap      denseHeap
}

func newDenseDijkstra(n int) *DenseDijkstra {
	d := &DenseDijkstra{
		dist:      make([]float64, n),
		distGen:   make([]uint32, n),
		prev:      make([]int, n),
		bannedGen: make([]uint32, n),
		heap:      make(denseHeap, 0, n),
	}
	for i := range d.prev {
		d.prev[i] = denseNoNode
	}
	return d
}

func (d *DenseDijkstra) nextBannedGen() uint32 {
	d.bGen++
	if d.bGen == 0 {
		for i := range d.bannedGen {
			d.bannedGen[i] = 0
		}
		d.bGen = 1
	}
	return d.bGen
}

func (d *DenseDijkstra) run(g *denseGraph, source int, bannedTag uint32, edgeFrom, edgeTo int, earlyTarget int) {
	d.gen++
	if d.gen == 0 {
		for i := range d.distGen {
			d.distGen[i] = 0
		}
		d.gen = 1
	}
	gen := d.gen
	d.heap = d.heap[:0]
	d.dist[source] = 0
	d.distGen[source] = gen
	d.prev[source] = denseNoNode
	d.heap = append(d.heap, denseHeapItem{cost: 0, node: source, id: g.ids[source]})
	for len(d.heap) > 0 {
		it := heap.Pop(&d.heap).(denseHeapItem)
		u := it.node
		if d.distGen[u] == gen && it.cost > d.dist[u] {
			continue
		}
		if earlyTarget >= 0 && u == earlyTarget {
			break
		}
		for _, e := range g.adj[u] {
			v := e.to
			if bannedTag != 0 && d.bannedGen[v] == bannedTag {
				continue
			}
			if edgeFrom >= 0 && u == edgeFrom && v == edgeTo {
				continue
			}
			cand := it.cost + e.w
			cur := inf()
			if d.distGen[v] == gen {
				cur = d.dist[v]
			}
			if cand < cur {
				d.dist[v] = cand
				d.distGen[v] = gen
				d.prev[v] = u
				heap.Push(&d.heap, denseHeapItem{cost: cand, node: v, id: g.ids[v]})
			}
		}
	}
}

func inf() float64 {
	return math.Inf(1)
}

func (d *DenseDijkstra) reachable(node int) bool { return d.distGen[node] == d.gen }
func (d *DenseDijkstra) distance(node int) float64 {
	if !d.reachable(node) {
		return inf()
	}
	return d.dist[node]
}

func (d *DenseDijkstra) traceFirstHop(source, dst int) (int, bool) {
	cur := dst
	steps := 0
	for {
		steps++
		if steps > len(d.prev)+2 || !d.reachable(cur) {
			return denseNoNode, false
		}
		parent := d.prev[cur]
		if parent == denseNoNode {
			return denseNoNode, false
		}
		if parent == source {
			return cur, true
		}
		cur = parent
	}
}

func (d *DenseDijkstra) pathLength(source, dst int) int {
	if dst == source || !d.reachable(dst) {
		return 0
	}
	cur := dst
	hops := 0
	for cur != source {
		parent := d.prev[cur]
		if parent == denseNoNode {
			return 0
		}
		hops++
		cur = parent
	}
	return hops
}

type denseAltTree struct {
	prev []int
	fh   []int
	dist []float64
}

// computeRouteTable 用 LSDB 快照算出全量转发表。
func computeRouteTable(self NodeID, descs map[NodeID]NodeDescriptor, version uint64) *RouteTable {
	adj := buildGraph(descs)
	g, src := buildDenseGraph(adj, self)
	n := len(g.ids)
	t := &RouteTable{Self: self, Version: version, Routes: make(map[NodeID]RouteDecision)}

	main := newDenseDijkstra(n)
	main.run(g, src, 0, -1, -1, -1)

	primaryOf := make([]int, n)
	hopsOf := make([]int, n)
	for i := range primaryOf {
		primaryOf[i] = denseNoNode
	}
	hopCounts := make([]int, n)
	for dst := 0; dst < n; dst++ {
		if dst == src || !main.reachable(dst) {
			continue
		}
		fh, ok := main.traceFirstHop(src, dst)
		if !ok {
			continue
		}
		primaryOf[dst] = fh
		hopCounts[fh]++
		hopsOf[dst] = main.pathLength(src, dst)
	}

	fallback := newDenseDijkstra(n)
	altTrees := make(map[int]*denseAltTree)
	markPathIntermediates := func(dst int, tag uint32) {
		cur := dst
		for {
			parent := main.prev[cur]
			if parent == denseNoNode || parent == src {
				break
			}
			fallback.bannedGen[parent] = tag
			cur = parent
		}
		// 源/目的永不禁用
		fallback.bannedGen[src] = 0
		fallback.bannedGen[dst] = 0
	}

	for dst := 0; dst < n; dst++ {
		if dst == src || primaryOf[dst] == denseNoNode {
			continue
		}
		primary := primaryOf[dst]
		dec := RouteDecision{
			Primary: g.ids[primary],
			Cost:    main.distance(dst),
			Hops:    hopsOf[dst],
		}
		if hopsOf[dst] <= 1 {
			t.Routes[g.ids[dst]] = dec
			continue
		}

		// 无共享首跳：单目的地早停 Dijkstra，不做整树缓存。
		if hopCounts[primary] < 2 {
			tag := fallback.nextBannedGen()
			markPathIntermediates(dst, tag)
			fallback.run(g, src, tag, src, primary, dst)
			if hop, ok := fallback.traceFirstHop(src, dst); ok && hop != primary {
				dec.Backup = g.ids[hop]
				dec.BackupCost = fallback.distance(dst)
				dec.HasBackup = true
			}
			t.Routes[g.ids[dst]] = dec
			continue
		}

		tree := altTrees[primary]
		if tree == nil {
			fallback.run(g, src, 0, src, primary, -1)
			tree = &denseAltTree{
				prev: make([]int, n),
				fh:   make([]int, n),
				dist: make([]float64, n),
			}
			for i := 0; i < n; i++ {
				tree.fh[i] = denseNoNode
				if fallback.reachable(i) {
					tree.prev[i] = fallback.prev[i]
					tree.dist[i] = fallback.dist[i]
				} else {
					tree.prev[i] = denseNoNode
					tree.dist[i] = inf()
				}
			}
			for i := 0; i < n; i++ {
				if i == src || tree.prev[i] == denseNoNode || tree.fh[i] != denseNoNode {
					continue
				}
				cur := i
				for {
					if tree.fh[cur] != denseNoNode {
						tree.fh[i] = tree.fh[cur]
						break
					}
					parent := tree.prev[cur]
					if parent == denseNoNode {
						break
					}
					if parent == src {
						tree.fh[i] = cur
						break
					}
					cur = parent
				}
			}
			altTrees[primary] = tree
		}

		cand := tree.fh[dst]
		if cand == denseNoNode || cand == primary {
			t.Routes[g.ids[dst]] = dec
			continue
		}
		// 检查缓存替代路径是否与主路径内部节点相交。
		tag := fallback.nextBannedGen()
		markPathIntermediates(dst, tag)
		collides := false
		cur := dst
		for {
			parent := tree.prev[cur]
			if parent == denseNoNode || parent == src {
				break
			}
			if fallback.bannedGen[parent] == tag {
				collides = true
				break
			}
			cur = parent
		}
		if !collides {
			dec.Backup = g.ids[cand]
			dec.BackupCost = tree.dist[dst]
			dec.HasBackup = true
		} else {
			fallback.run(g, src, tag, src, primary, dst)
			if hop, ok := fallback.traceFirstHop(src, dst); ok && hop != primary {
				dec.Backup = g.ids[hop]
				dec.BackupCost = fallback.distance(dst)
				dec.HasBackup = true
			}
		}
		t.Routes[g.ids[dst]] = dec
	}
	return t
}

// computeRouteTableReference 是旧的逐目的地朴素实现，仅用于等价性测试。
func computeRouteTableReference(self NodeID, descs map[NodeID]NodeDescriptor, version uint64) *RouteTable {
	t := &RouteTable{Self: self, Version: version, Routes: make(map[NodeID]RouteDecision)}
	adj := buildGraph(descs)
	base := runDijkstraRef(self, adj, nil)
	dsts := make([]NodeID, 0, len(base.dist))
	for id := range base.dist {
		if id != self {
			dsts = append(dsts, id)
		}
	}
	sort.Slice(dsts, func(i, j int) bool { return lessNodeID(dsts[i], dsts[j]) })
	for _, dst := range dsts {
		path := pathToRef(self, dst, base)
		if len(path) == 0 {
			continue
		}
		dec := RouteDecision{Primary: path[0], Cost: base.dist[dst], Hops: len(path)}
		if len(path) > 1 {
			banned := make(map[NodeID]struct{}, len(path)-1)
			for _, id := range path[:len(path)-1] {
				banned[id] = struct{}{}
			}
			alt := runDijkstraRef(self, adj, banned)
			if d, ok := alt.dist[dst]; ok {
				if hop := alt.first[dst]; hop != dec.Primary {
					dec.Backup = hop
					dec.BackupCost = d
					dec.HasBackup = true
				}
			}
		}
		t.Routes[dst] = dec
	}
	return t
}

type dijkstraResult struct {
	dist  map[NodeID]float64
	prev  map[NodeID]NodeID
	first map[NodeID]NodeID
}

func runDijkstraRef(self NodeID, adj map[NodeID]map[NodeID]float64, banned map[NodeID]struct{}) dijkstraResult {
	dist := map[NodeID]float64{self: 0}
	prev := make(map[NodeID]NodeID)
	first := make(map[NodeID]NodeID)
	done := make(map[NodeID]struct{})
	for {
		u := NodeID{}
		best := 0.0
		found := false
		for id, d := range dist {
			if _, ok := done[id]; ok {
				continue
			}
			if !found || d < best {
				u, best, found = id, d, true
			}
		}
		if !found {
			break
		}
		done[u] = struct{}{}
		for v, w := range adj[u] {
			if _, ban := banned[v]; ban {
				continue
			}
			nd := dist[u] + w
			if old, ok := dist[v]; ok && nd >= old {
				continue
			}
			dist[v] = nd
			prev[v] = u
			if u == self {
				first[v] = v
			} else {
				first[v] = first[u]
			}
		}
	}
	return dijkstraResult{dist: dist, prev: prev, first: first}
}

func pathToRef(self, dst NodeID, r dijkstraResult) []NodeID {
	if _, ok := r.dist[dst]; !ok || dst == self {
		return nil
	}
	var rev []NodeID
	cur := dst
	for cur != self {
		rev = append(rev, cur)
		p, ok := r.prev[cur]
		if !ok {
			return nil
		}
		cur = p
	}
	out := make([]NodeID, 0, len(rev))
	for i := len(rev) - 1; i >= 0; i-- {
		out = append(out, rev[i])
	}
	return out
}
